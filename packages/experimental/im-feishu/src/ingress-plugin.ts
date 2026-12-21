/** Tool-free IM ingress process: durable admission, authenticated tenant IPC and platform replies. */
import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-cmdline'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { SqliteStorageBackend } from '@deepseek-ai/dsh-storage-sqlite'
import {
  DingTalkAmbiguousTimeoutError,
  DingTalkOutboundError,
  dingTalkTransportConfigSchema,
  DingTalkTransport,
  type DingTalkTransportDependencies,
} from '@deepseek-ai/dsh-experimental-im-dingtalk'
import { encodeOperatorBindingKey, operatorBindingSchema } from './storage.ts'
import {
  IngressService,
  type TenantIpcClientProvider,
  type ImReplySender,
} from './ingress.ts'
import {
  buildPlatformTransport,
  openIngressStorage,
  registerSharedCardChannel,
  routeSharedFeishuCardAction,
  runIngressDispatchLoop,
} from './ingress-bootstrap.ts'
import { emitFatalDiagnostic } from './fatal-diagnostics.ts'
import { isRecoverableDispatchBusy, isRecoverableWriterBusy, TenantIpcClient } from './ipc.ts'
import { releaseAfterQuiescence } from './shutdown-barrier.ts'
import { ImWriterLease } from './writer-lease.ts'
import { feishuTransportConfigSchema, type FeishuTransport, type FeishuTransportDependencies } from './feishu-transport.ts'
import {
  parseFeishuAppId,
  parseFeishuTenantId,
  parseTargetTenantId,
  type IngressDurableAcceptor,
  type TargetTenantId,
} from './types.ts'
import { InteractionIngress, interactionIngressConfigSchema, publishedInteractionDomain } from './interaction-ingress.ts'
import { CardConsumers } from './card-channel.ts'
import type { DurableHeadlessCardChannel } from './headless-card-channel.ts'
import { isCloudProjectPublicationCardAction } from './cloud-project-publication.ts'
import { parseAuthenticatedCloudProjectPubCardEvent } from './publication-card-adapter.ts'
import { isPublicationApprovalCardAction } from './publication-card.ts'
import { PublicationIngressBridge, ingressPublicationConfigSchema } from './publication-ingress.ts'
import { classifyGroupMention } from './group-mention.ts'
import { parseIngressDeliveryKey } from './delivery-identity.ts'
import { DingTalkReplySender } from './reply-senders.ts'
import { extractGroupChallengeCode, extractParticipantChallengeCode } from './cloud-deployment-store.ts'
import { extractDingTalkGroupChallengeCode, extractDingTalkParticipantChallengeCode } from './cloud-dingtalk-store.ts'
import {
  IngressDeploymentRouteStore,
  IngressProjectScheduledDeliveryStore,
  IngressRouteIpcServer,
  IngressScheduledDeliveryStore,
  ingressDeploymentRouteDomainSpec,
  ingressProjectScheduledDeliveryDomainSpec,
  ingressScheduledDeliveryDomainSpec,
  type IngressNotificationDeliveryHooks,
} from './ingress-route-state.ts'
import { applyIngressP2CarryForwardLedgerIfPresent } from './store-recovery.ts'
import { FeishuAmbiguousTimeoutError, FeishuOutboundError } from './feishu-outbound.ts'
import {
  OWNER_NOTICE_CAPABILITY_VERSION,
  OwnerNoticeDispatcher,
  OwnerNoticeHandoffService,
  OwnerNoticeStorage,
  assertTrustedHandoffDirectory,
  ownerNoticeDomainSpec,
  ownerNoticePluginConfigSchema,
  ownerNoticesCapability,
  type ExpectedOwnerBinding,
  type FeishuNoticeTextSender,
} from './owner-notice.ts'

export { OWNER_NOTICE_CAPABILITY_VERSION, ownerNoticesCapability }

/**
 * Run one dispatch interval pass.
 * Writer contention, typed admission deferrals and transient socket disconnects leave ingress running.
 * @param dispatch - Pending delivery dispatch for every configured tenant.
 * @param poll - Established interaction publication and recovery, when interactions are configured.
 * @param onDefer - Optional observer invoked with each recoverable deferral error.
 * @returns True when a recoverable condition deferred part of the pass. The caller keeps the same interval.
 */
export async function runIngressDispatchPass(
  dispatch: () => Promise<void>,
  poll: (() => Promise<void>) | undefined,
  onDefer?: (error: unknown) => void,
): Promise<boolean> {
  let deferred = false
  try {
    await dispatch()
  } catch (error) {
    if (!deferTenantPass(error, isRecoverableDispatchBusy)) throw error
    onDefer?.(error)
    deferred = true
  }
  try {
    await poll?.()
  } catch (error) {
    if (!deferTenantPass(error, isRecoverableWriterBusy)) throw error
    onDefer?.(error)
    deferred = true
  }
  return deferred
}

function deferTenantPass(error: unknown, isBusy: (error: unknown) => boolean): boolean {
  if (error instanceof AggregateError) {
    return error.errors.length > 0 && error.errors.every(failure => deferTenantPass(failure, isBusy))
  }
  if (isBusy(error)) return true
  if (!(error instanceof Error)) return false
  if ('code' in error && (error.code === 'ECONNRESET' || error.code === 'ECONNREFUSED' || error.code === 'EPIPE' || error.code === 'ENOENT')) return true
  return error.message === 'IPC socket connection closed' || error.message === 'TenantIpcClient is not connected'
}

/**
 * Optional Cordis seam providing external platform I/O fixtures for keyless qualification
 * while keeping the shipped `im-ingress` package entry, tenant/socket config, and `FeishuTransport` intact.
 */
export interface ImIngressExternalFixture {
  readonly feishu?: FeishuTransportDependencies | undefined
  readonly dingtalk?: DingTalkTransportDependencies | undefined
  readonly reconcileNotification?: IngressNotificationDeliveryHooks['reconcileByIdempotencyKey']
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    imIngress: IngressService
    imIngressExternalFixture?: ImIngressExternalFixture
  }
}

export const name = 'im-ingress'
export const inject = ['storage']

/** Feishu transport settings resolved by the platform owner, with explicit channel selection. */
export const feishuChannelConfigSchema = feishuTransportConfigSchema.extend({ kind: z.literal('feishu') }).strict()
/** DingTalk transport settings resolved by the platform owner, with explicit channel selection. */
export const dingTalkChannelConfigSchema = dingTalkTransportConfigSchema.extend({ kind: z.literal('dingtalk') }).strict()
/** Supported production channels; each has a concrete current consumer. */
export const imChannelConfigSchema = z.discriminatedUnion('kind', [feishuChannelConfigSchema, dingTalkChannelConfigSchema])
/** Resolved platform selection and limits. */
export type ImChannelConfig = z.output<typeof imChannelConfigSchema>

/** Fixed tenant endpoint identity and deployment-resolved transport limits. */
export const tenantConnectionConfigSchema = z.object({
  socketPath: z.string().min(1), systemdSocketRoot: z.string().min(1).optional(),
  trustedUid: z.number().int().nonnegative().optional(), trustedGid: z.number().int().nonnegative().optional(),
  workspaceId: z.string().min(1).optional(),
  /** Optional permissioned local Unix socket serving tenant-to-ingress route prepare/commit/inspect commands. */
  routeIpcSocketPath: z.string().min(1).optional(),
  /** Optional POSIX mode (`0o600` same-user or `0o660` per-tenant group) for `routeIpcSocketPath`. */
  routeIpcSocketMode: z.union([z.literal(0o600), z.literal(0o660)]).optional(),
  /** Optional required per-tenant GID for `routeIpcSocketPath` when serving cross-user `0o660` route IPC. */
  routeIpcTrustedClientGid: z.number().int().nonnegative().optional(),
  /** Optional authorized default operator ID used for dynamically bound cloud Feishu group routes on this tenant. */
  defaultOperatorId: z.string().min(1).optional(),
  connectTimeoutMs: z.number().int().positive().default(5000),
  handshakeTimeoutMs: z.number().int().positive().default(5000),
  requestTimeoutMs: z.number().int().positive().default(30000),
  maxPendingRequests: z.number().int().positive().default(128),
  maxFrameBytes: z.number().int().positive().default(1048576),
}).strict().superRefine((endpoint, ctx) => {
  if ((endpoint.routeIpcSocketMode !== undefined || endpoint.routeIpcTrustedClientGid !== undefined)
    && endpoint.routeIpcSocketPath === undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['routeIpcSocketPath'],
      message: 'routeIpcSocketMode and routeIpcTrustedClientGid require routeIpcSocketPath',
    })
  }
  if (endpoint.routeIpcSocketMode === 0o660 && endpoint.routeIpcTrustedClientGid === undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['routeIpcTrustedClientGid'],
      message: 'routeIpcSocketMode 0o660 requires routeIpcTrustedClientGid',
    })
  }
})
/** Resolved endpoint configuration; tests must explicitly supply their local client factory. */
export type TenantConnectionConfig = z.output<typeof tenantConnectionConfigSchema>
/** Explicit ingress process identity, channel, retained-work limits and shutdown deadline. */
export const ingressPluginConfigSchema = z.object({
  ingressId: z.string().min(1).default('im-ingress'), stateDirectory: z.string().min(1),
  tenants: z.record(z.string().min(1), tenantConnectionConfigSchema), channel: imChannelConfigSchema.optional(),
  /** Desktop-managed DingTalk Stream and optional static 1:1 operator binding (or org challenge-bound mode). */
  cloudDingTalk: z.object({
    clientId: z.string().min(1),
    clientSecret: z.string().min(1),
    corpId: z.string().min(1),
    senderId: z.string().min(1).optional(),
    conversationId: z.string().min(1).optional(),
    targetTenantId: z.string().min(1),
    allowGroupChat: z.boolean().default(false),
    proactiveDeliveryEnabled: z.boolean().default(false),
    robotCode: z.string().min(1).optional(),
  }).strict().optional(),
  operatorBindings: z.array(operatorBindingSchema).optional(),
  interactions: interactionIngressConfigSchema.optional(),
  /** Canonical workspace path advertised on the shared `cardChannel` service when Feishu is enabled. */
  cardChannelWorkspace: z.string().min(1).optional(),
  /** Optional explicit durable binding key scoping the shared headless `cardChannel` recipient. */
  cardChannelBindingKey: z.string().min(1).optional(),
  /** Opt-in Stage 3 widened text publication bridge; independent of optional tool approvals. */
  publication: ingressPublicationConfigSchema.optional(),
  ownerNotices: ownerNoticePluginConfigSchema.optional(),
  maxStoredDeliveries: z.number().int().positive().default(10000),
  maxPendingAdmissions: z.number().int().positive().default(128),
  maxPromptBytes: z.number().int().positive().default(65536), maxReplyBytes: z.number().int().positive().default(65536),
  maxEventAgeMs: z.number().int().positive().default(300000), maxFutureSkewMs: z.number().int().nonnegative().default(60000),
  maxOutboxAttempts: z.number().int().positive().default(5),
  dispatchIntervalMs: z.number().int().nonnegative().default(1000),
  audienceRefreshIntervalMs: z.number().int().positive().default(15000),
  shutdownTimeoutMs: z.number().int().positive().max(2147483647).default(15000),
}).strict().superRefine((config, ctx) => {
  const dingTalk = config.cloudDingTalk
  if (!dingTalk) return
  if (config.channel?.kind === 'dingtalk' || !config.tenants[dingTalk.targetTenantId]?.defaultOperatorId) {
    ctx.addIssue({ code: 'custom', path: ['cloudDingTalk'],
      message: 'Cloud DingTalk requires a tenant default operator and exclusive DingTalk transport ownership' })
  }
})
/** Raw plugin settings before explicit default resolution. */
export type IngressPluginRawConfig = z.input<typeof ingressPluginConfigSchema>
/** Validated deployment settings. */
export type IngressPluginConfig = z.output<typeof ingressPluginConfigSchema>
/**
 * Explicit test-only endpoint adapter.
 * @param targetTenantId - Administrator-selected tenant identity.
 * @param config - Resolved endpoint settings.
 * @returns A real client owned by this ingress lifetime.
 */
export type TenantIpcClientFactory = (targetTenantId: string, config: TenantConnectionConfig) => TenantIpcClient
/** Direct owner tests may inject transport dependencies; production never falls back to logging replies. */
export interface IngressPluginDependencies {
  readonly replySender?: ImReplySender | undefined
  readonly ownerNoticeSender?: FeishuNoticeTextSender | undefined
  readonly clientFactory?: TenantIpcClientFactory | undefined
  readonly feishu?: FeishuTransportDependencies | undefined
  readonly dingtalk?: DingTalkTransportDependencies | undefined
  readonly reconcileNotification?: IngressNotificationDeliveryHooks['reconcileByIdempotencyKey']
}

/**
 * Mount an ingress process with one writer lease and one owned cleanup operation.
 * @param ctx - Tool-free Cordis context; production requires the launcher's exit and readiness services.
 * @param rawConfig - Raw deployment settings, resolved once before opening storage.
 * @param depsOrSender - Explicit owner-test dependencies or reply sender.
 */
export async function apply(ctx: Context, rawConfig: IngressPluginRawConfig,
  depsOrSender?: ImReplySender | IngressPluginDependencies): Promise<void> {
  const config = ingressPluginConfigSchema.parse(rawConfig)
  const deps: IngressPluginDependencies = depsOrSender && 'sendReply' in depsOrSender
    ? { replySender: depsOrSender } : (depsOrSender ?? {})
  const externalFixture = ctx.get('imIngressExternalFixture')
  if (config.interactions && config.channel?.kind !== 'feishu') throw new Error('Interactive cards require the Feishu channel')
  if (config.publication && config.channel?.kind !== 'feishu') {
    throw new Error('Stage 3 widened text publication requires the Feishu channel')
  }
  if (config.publication && !config.tenants[config.publication.targetTenantId]) {
    throw new Error('Stage 3 publication references an unconfigured tenant')
  }
  if (config.ownerNotices?.enabled && config.channel?.kind !== 'feishu' && !deps.ownerNoticeSender) {
    throw new Error('Owner notifications require an active Feishu channel')
  }
  if (!config.channel && !deps.replySender) throw new Error('Ingress requires an explicit channel or owner-test reply sender')
  if (config.channel && config.dispatchIntervalMs === 0) throw new Error('Production channel requires a positive dispatch interval')
  const appExit = ctx.get('appExit')
  const appReady = ctx.get('appReady')
  if ((config.channel || config.dispatchIntervalMs > 0) && (!appExit || !appReady)) {
    throw new Error('IM ingress requires launcher appExit and appReady services')
  }
  for (const endpoint of Object.values(config.tenants)) {
    if (deps.clientFactory) continue
    if (endpoint.trustedUid !== 0 || endpoint.trustedGid === undefined || !endpoint.workspaceId || !endpoint.systemdSocketRoot) {
      throw new Error('Production tenant requires trustedUid: 0, trustedGid, workspaceId and systemdSocketRoot')
    }
    if (!isAbsolute(endpoint.socketPath) || !isAbsolute(endpoint.systemdSocketRoot)
      || realpathSync(endpoint.systemdSocketRoot) !== resolve(endpoint.systemdSocketRoot)) {
      throw new Error('Production tenant socket and root must be absolute; root must be canonical')
    }
  }
  for (const binding of config.operatorBindings ?? []) {
    if (!config.tenants[binding.targetTenantId]) throw new Error('Operator binding references an unconfigured tenant')
  }
  if (config.channel?.kind === 'feishu' && config.channel.projectGroup !== undefined
    && !config.tenants[config.channel.projectGroup.targetTenantId]) {
    throw new Error('Project group references an unconfigured tenant')
  }

  const lease = await ImWriterLease.acquire(config.stateDirectory)
  let transport: FeishuTransport | DingTalkTransport | undefined
  let cloudDingTalkTransport: DingTalkTransport | undefined
  let ingress: IngressService | undefined
  let interactions: InteractionIngress | undefined
  let headlessCardChannel: DurableHeadlessCardChannel | undefined
  const cardConsumers = new CardConsumers()
  let publicationBridge: PublicationIngressBridge | undefined
  let feishuChannel: FeishuTransport | undefined
  let sqlite: SqliteStorageBackend | undefined
  let unregisterBackend: (() => void) | undefined
  let noticeSqlite: SqliteStorageBackend | undefined
  let unregisterNoticeBackend: (() => void) | undefined
  let ownerNoticesService: OwnerNoticeHandoffService | undefined
  const routeIpcServers: IngressRouteIpcServer[] = []
  const isShuttingDown = (): boolean => closed || abort.signal.aborted
  const clients = new Set<TenantIpcClient>()
  const readyClients = new Map<string, TenantIpcClient>()
  const connecting = new Map<string, Promise<TenantIpcClient>>()
  const abort = new AbortController()
  let pump: Promise<void> | undefined
  let noticePump: Promise<void> | undefined
  let cancelReady: (() => void) | undefined
  let closing: Promise<void> | undefined
  let closed = false
  const assertAccepting = () => { if (closed) throw new Error('IM ingress is closed') }

  const cleanup = (): Promise<void> => {
    if (closing) return closing
    closed = true
    abort.abort()
    closing = releaseAfterQuiescence(async () => {
      const registrationErrors: unknown[] = []
      try { cancelReady?.() } catch (error) { registrationErrors.push(error) }
      const pendingConnects = [...connecting.values()]
      const work: Promise<unknown>[] = []
      for (const routeServer of routeIpcServers) work.push(routeServer.close())
      if (transport) work.push(transport.close())
      if (cloudDingTalkTransport) work.push(cloudDingTalkTransport.close())
      if (headlessCardChannel) work.push(headlessCardChannel.close())
      if (interactions) work.push(interactions.close())
      if (publicationBridge) work.push(publicationBridge.close())
      if (ingress) work.push(ingress.close())
      if (pump) work.push(pump)
      if (noticePump) work.push(noticePump)
      const connectResults = await Promise.allSettled(pendingConnects)
      const results = await Promise.allSettled(work)
      const clientResults = await Promise.allSettled(Array.from(clients, client => client.close()))
      const errors: unknown[] = [...registrationErrors]
      for (const result of connectResults) {
        if (result.status === 'rejected' && result.reason instanceof AggregateError
          && result.reason.message === 'Tenant connection cleanup failed') {
          errors.push(result.reason)
        }
      }
      for (const result of [...results, ...clientResults]) if (result.status === 'rejected') errors.push(result.reason)
      if (errors.length === 1) {
        const primary = errors[0]
        throw primary instanceof Error ? primary : new Error('IM ingress work did not drain', { cause: primary })
      }
      if (errors.length > 1) throw new AggregateError(errors, 'IM ingress work did not drain')
    }, async () => {
      const errors: unknown[] = []
      const closeBackend = async (database: SqliteStorageBackend | undefined, unregister: (() => void) | undefined) => {
        if (errors.length > 0) return
        try { await database?.close() } catch (error) { errors.push(error); return }
        try { unregister?.() } catch (error) { errors.push(error) }
      }
      await closeBackend(sqlite, unregisterBackend)
      await closeBackend(noticeSqlite, unregisterNoticeBackend)
      if (errors.length === 0) {
        try { await lease.release() } catch (error) { errors.push(error) }
      }
      if (errors.length === 1) {
        const primary = errors[0]
        throw primary instanceof Error ? primary : new Error('IM ingress storage cleanup failed', { cause: primary })
      }
      if (errors.length > 1) throw new AggregateError(errors, 'IM ingress storage cleanup failed')
    }, config.shutdownTimeoutMs, 'IM ingress shutdown deadline exceeded', (error) => {
      ctx.logger.error('IM ingress shutdown continued after the deadline', error)
      emitFatalDiagnostic('im-ingress', 'IM ingress shutdown continued after the deadline', error)
    })
    return closing
  }
  ctx.effect(() => cleanup, 'IM ingress ownership')

  try {
    const ingressSqlitePath = join(config.stateDirectory, 'ingress.sqlite')
    await applyIngressP2CarryForwardLedgerIfPresent({ sqlitePath: ingressSqlitePath })
    const openedStorage = await openIngressStorage(
      ctx,
      config.stateDirectory,
      `sqlite:im-ingress:${config.ingressId}`,
      config.operatorBindings ?? [],
    )
    sqlite = openedStorage.sqlite
    unregisterBackend = openedStorage.unregisterBackend
    const facility = openedStorage.facility
    const storage = openedStorage.storage
    const deploymentRouteStore = new IngressDeploymentRouteStore(
      await facility.open(ingressDeploymentRouteDomainSpec),
      Date.now,
      { sqlitePath: ingressSqlitePath },
    )
    const scheduledDeliveryStore = new IngressScheduledDeliveryStore(await facility.open(ingressScheduledDeliveryDomainSpec))
    const projectScheduledDeliveryStore = new IngressProjectScheduledDeliveryStore(
      await facility.open(ingressProjectScheduledDeliveryDomainSpec),
      () => new Date(),
      { sqlitePath: ingressSqlitePath },
    )
    const defaultOperators: Record<string, string> = {}
    const routeCoordinatedTenants: string[] = []
    for (const [tenantId, endpoint] of Object.entries(config.tenants)) {
      const bindingOp = (config.operatorBindings ?? []).find(b => b.targetTenantId === tenantId)?.operatorId
      const groupOp = config.channel?.kind === 'feishu' && config.channel.projectGroup?.targetTenantId === tenantId
        ? config.channel.projectGroup.operatorId
        : undefined
      const resolvedOp = endpoint.defaultOperatorId ?? bindingOp ?? groupOp
      if (resolvedOp !== undefined) defaultOperators[tenantId] = resolvedOp
      if (endpoint.routeIpcSocketPath !== undefined) {
        const hasStaticIngress = (config.operatorBindings ?? []).some(b => b.targetTenantId === tenantId)
          || (config.channel?.kind === 'feishu' && config.channel.projectGroup?.targetTenantId === tenantId)
        await deploymentRouteStore.ensureTenantSeed({
          tenantId,
          revisionId: 'rev-0',
          ingressEnabled: hasStaticIngress,
        })
        const socketPolicy = endpoint.routeIpcSocketMode !== undefined || endpoint.routeIpcTrustedClientGid !== undefined
          ? {
            ...(endpoint.routeIpcSocketMode !== undefined ? { socketMode: endpoint.routeIpcSocketMode } : {}),
            ...(endpoint.routeIpcTrustedClientGid !== undefined ? { expectedClientGid: endpoint.routeIpcTrustedClientGid } : {}),
          }
          : undefined
        const routeServer = new IngressRouteIpcServer(
          endpoint.routeIpcSocketPath,
          tenantId,
          deploymentRouteStore,
          undefined,
          socketPolicy,
        )
        await routeServer.listen()
        routeIpcServers.push(routeServer)
        routeCoordinatedTenants.push(tenantId)
      }
    }
    const botOpenId = config.channel?.kind === 'feishu'
      ? (config.channel.botOpenId ?? config.channel.projectGroup?.botOpenId)
      : undefined

    const provider = {
      getClient(targetTenantId: TargetTenantId): Promise<TenantIpcClient> {
        if (closed) return Promise.reject(new Error('IM ingress is closed'))
        const cached = readyClients.get(targetTenantId)
        if (cached?.isConnected()) return Promise.resolve(cached)
        const pending = connecting.get(targetTenantId)
        if (pending) return pending
        const endpoint = config.tenants[targetTenantId]
        if (!endpoint) return Promise.reject(new Error('Unconfigured tenant'))
        const connection = Promise.resolve().then(async () => {
          if (closed) throw new Error('IM ingress is closed')
          if (cached) {
            await cached.close()
            clients.delete(cached)
            readyClients.delete(targetTenantId)
          }
          const client = deps.clientFactory ? deps.clientFactory(targetTenantId, endpoint)
            : new TenantIpcClient({ ...endpoint, ingressId: config.ingressId, targetTenantId })
          clients.add(client)
          try {
            await client.connect()
            assertAccepting()
            readyClients.set(targetTenantId, client)
            return client
          } catch (error) {
            try { await client.close() } catch (closeError) {
              throw new AggregateError([error, closeError], 'Tenant connection cleanup failed')
            }
            clients.delete(client)
            throw error
          }
        }).finally(() => { connecting.delete(targetTenantId) })
        connecting.set(targetTenantId, connection)
        return connection
      },
    } satisfies TenantIpcClientProvider
    const acceptor: IngressDurableAcceptor = {
      handleIncomingMessage(message) {
        if (!ingress || closed) return Promise.reject(new Error('IM ingress is not accepting messages'))
        return ingress.handleIncomingMessage(message)
      },
    }
    let handleCloudProjectPublicationCardAction: (
      rawEvent: unknown,
    ) => Promise<{ readonly success: boolean; readonly toast: string }> = () => Promise.resolve({
      success: false,
      toast: '该发布审批操作已失效、被篡改或无权限。',
    })
    const builtTransport = buildPlatformTransport({
      channel: config.channel,
      acceptor,
      replySender: deps.replySender,
      feishuDeps: deps.feishu ?? externalFixture?.feishu,
      dingtalkDeps: deps.dingtalk ?? externalFixture?.dingtalk,
      requireSoleAppBot: config.publication !== undefined,
      resolveGroupRoute: message => ingress?.resolveGroupRouteForMessage(message),
      allowGroupBindingChallenges: Boolean(botOpenId && routeCoordinatedTenants.length > 0),
      handleFeishuCardAction: async (action, rawEvent) => {
        if (closed) throw new Error('IM interactions are not accepting callbacks')
        if (isCloudProjectPublicationCardAction(action.actionValue)) {
          return handleCloudProjectPublicationCardAction(rawEvent)
        }
        if (isPublicationApprovalCardAction(action.actionValue)) {
          if (!publicationBridge) {
            return { success: false, toast: 'Publication approval is disabled.' }
          }
          return publicationBridge.handleRawCardAction(rawEvent)
        }
        return routeSharedFeishuCardAction(action, { interactions, headlessCardChannel })
      },
    })
    transport = builtTransport.transport
    feishuChannel = builtTransport.feishuChannel
    const managedDingTalk = config.cloudDingTalk
    if (managedDingTalk) {
      const secondary = new DingTalkTransport({
        clientId: managedDingTalk.clientId,
        clientSecret: managedDingTalk.clientSecret,
        expectedCorpId: managedDingTalk.corpId,
        autoReconnect: true,
        allowGroupChat: managedDingTalk.allowGroupChat,
        proactiveDeliveryEnabled: managedDingTalk.proactiveDeliveryEnabled,
        ...(managedDingTalk.robotCode !== undefined ? { robotCode: managedDingTalk.robotCode } : {}),
      }, acceptor, deps.dingtalk ?? externalFixture?.dingtalk)
      cloudDingTalkTransport = secondary
      deploymentRouteStore.setDingTalkListenerStatus(tenantId => tenantId === managedDingTalk.targetTenantId
        ? {
          clientId: managedDingTalk.clientId,
          corpId: managedDingTalk.corpId,
          connected: secondary.isConnected(),
          allowGroupChat: secondary.allowsGroupChat(),
          proactiveQualified: secondary.isProactiveQualified(),
        }
        : undefined)
    } else if (config.channel?.kind === 'dingtalk' && transport instanceof DingTalkTransport) {
      const primaryDt = transport
      const dtCfg = config.channel
      deploymentRouteStore.setDingTalkListenerStatus(() => ({
        clientId: dtCfg.clientId,
        ...(dtCfg.expectedCorpId !== undefined ? { corpId: dtCfg.expectedCorpId } : {}),
        connected: primaryDt.isConnected(),
        allowGroupChat: primaryDt.allowsGroupChat(),
        proactiveQualified: primaryDt.isProactiveQualified(),
      }))
    }
    const activeDingTalkTransport = cloudDingTalkTransport
      ?? (transport instanceof DingTalkTransport ? transport : undefined)
    const configuredFeishuAppId = config.channel?.kind === 'feishu' ? config.channel.appId : null
    deploymentRouteStore.setFeishuListenerHooks({
      configuredAppId: configuredFeishuAppId,
      botOpenId: botOpenId ?? null,
      getListenerState: () => (feishuChannel ? feishuChannel.getListenerState() : 'not_configured'),
      getWebSocketState: () => (feishuChannel ? feishuChannel.getWebSocketState() : 'not_configured'),
      suspendFeishuApp: async (appId) => {
        if (configuredFeishuAppId !== appId || !feishuChannel) return
        await feishuChannel.suspendListener()
      },
      resumeFeishuApp: async (appId) => {
        if (configuredFeishuAppId !== appId || !feishuChannel) return
        if (feishuChannel.getListenerState() === 'stopped') {
          await feishuChannel.resumeListener()
        }
      },
    })
    const notificationSender = feishuChannel ?? deps.ownerNoticeSender
    if (notificationSender) {
      deploymentRouteStore.setNotificationDeliveryHooks({
        resolveRecipientDmChat: (query) => {
          const bindings = storage.listBindings().filter(row => row.targetTenantId === query.tenantId)
          const targetPerson = query.recipientFeishuPerson
          const matchByPerson = targetPerson
            ? bindings.find(row =>
              row.appId === targetPerson.appId
              && row.tenantId === targetPerson.tenantId
              && row.senderId === targetPerson.value)
            : undefined
          const matchByMember = bindings.find(row => row.operatorId === query.recipientMemberId)
          const matched = matchByPerson ?? matchByMember
          if (!matched) {
            return Promise.resolve({
              status: 'unbound' as const,
              reason: `No verified private Feishu DM binding for recipient '${query.recipientMemberId}'`,
            })
          }
          if (matched.revokedAt !== null) {
            return Promise.resolve({
              status: 'ineligible' as const,
              reason: `Private Feishu DM binding for '${query.recipientMemberId}' was revoked on ingress`,
            })
          }
          return Promise.resolve({ status: 'bound' as const, chatId: matched.chatId })
        },
        sendPrivateDm: async (input) => {
          try {
            const sent = await notificationSender.sendTextMessage({
              chatId: input.chatId,
              text: input.text,
              uuid: input.providerIdempotencyKey,
            })
            return { status: 'sent', providerMessageId: sent.messageId }
          } catch (error) {
            if (error instanceof FeishuAmbiguousTimeoutError) {
              return { status: 'uncertain', error: error.message }
            }
            if (error instanceof FeishuOutboundError) {
              const retryable = error.code === undefined || error.code >= 500 || error.code === 429
              return { status: 'failed', retryable, error: error.message }
            }
            return {
              status: 'uncertain',
              error: error instanceof Error ? error.message : 'Ambiguous Feishu DM send failure',
            }
          }
        },
        reconcileByIdempotencyKey: deps.reconcileNotification ?? externalFixture?.reconcileNotification,
      })
    }
    const dingTalkSender = cloudDingTalkTransport && new DingTalkReplySender(cloudDingTalkTransport)
    const platformSender = builtTransport.sender
    const sender = dingTalkSender && platformSender ? {
      sendReply(record: Parameters<ImReplySender['sendReply']>[0]) {
        return parseIngressDeliveryKey(record.deliveryKey).provider === 'dingtalk'
          ? dingTalkSender.sendReply(record)
          : platformSender.sendReply(record)
      },
    } : dingTalkSender ?? platformSender
    if (!sender) throw new Error('No configured platform reply sender')
    const { projectGroup, audienceLookup, privateDmVerifier } = builtTransport
    const isCloudGroupChat = (appId: string, chatId: string): boolean => (
      (projectGroup?.appId === appId && projectGroup.chatId === chatId)
      || deploymentRouteStore.hasBoundGroupChat(appId, chatId)
    )
    const resolveCloudExpectedTenantId = (targetTenantId: string): string | undefined => {
      const fromRoute = deploymentRouteStore.getTenantState(targetTenantId)?.activeGroupRoute?.feishuTenantId
      if (fromRoute !== undefined) return fromRoute
      if (config.channel?.kind !== 'feishu') return undefined
      const appId = config.channel.appId
      const binding = storage.listBindings().find(row => (
        row.provider === 'feishu'
        && row.revokedAt === null
        && row.verifiedChatType !== 'group'
        && row.targetTenantId === targetTenantId
        && row.appId === appId
        && !isCloudGroupChat(row.appId, row.chatId)
        && !storage.hasObservedGroupChat(row.provider, row.appId, row.tenantId, row.chatId)
      ))
      return binding?.tenantId
    }
    handleCloudProjectPublicationCardAction = async (
      rawEvent: unknown,
    ): Promise<{ readonly success: boolean; readonly toast: string }> => {
      const deniedToast = '该发布审批操作已失效、被篡改或无权限。'
      if (configuredFeishuAppId === null) return { success: false, toast: deniedToast }
      const candidateTenants = routeCoordinatedTenants.length > 0
        ? routeCoordinatedTenants
        : Object.keys(config.tenants)
      let matchedTarget: TargetTenantId | undefined
      let parsedEvent: Extract<ReturnType<typeof parseAuthenticatedCloudProjectPubCardEvent>, { readonly ok: true }>['event'] | undefined
      for (const candidateTenant of candidateTenants) {
        const expectedFeishuTenantId = resolveCloudExpectedTenantId(candidateTenant)
        if (expectedFeishuTenantId === undefined) continue
        const parsed = parseAuthenticatedCloudProjectPubCardEvent(rawEvent, {
          expectedAppId: parseFeishuAppId(configuredFeishuAppId),
          expectedTenantId: parseFeishuTenantId(expectedFeishuTenantId),
        })
        if (parsed.ok) {
          matchedTarget = parseTargetTenantId(candidateTenant)
          parsedEvent = parsed.event
          break
        }
      }
      if (!parsedEvent || !matchedTarget) {
        return { success: false, toast: deniedToast }
      }
      const activeBinding = storage.findActiveBinding(
        'feishu',
        parsedEvent.appId,
        parsedEvent.tenantId,
        parsedEvent.chatId,
        parsedEvent.senderId,
      )
      let verifiedDm = activeBinding !== undefined
        && activeBinding.targetTenantId === matchedTarget
        && activeBinding.verifiedChatType !== 'group'
        && !isCloudGroupChat(parsedEvent.appId, parsedEvent.chatId)
        && !storage.hasObservedGroupChat('feishu', parsedEvent.appId, parsedEvent.tenantId, parsedEvent.chatId)
        && (activeBinding.senderFamily === undefined || activeBinding.senderFamily === parsedEvent.senderFamily)
      if (verifiedDm && privateDmVerifier) {
        try {
          const check = await privateDmVerifier.verifyPrivateDmChat({
            chatId: parsedEvent.chatId,
            tenantId: parsedEvent.tenantId,
            memberIdType: parsedEvent.senderFamily,
            expectedMemberId: parsedEvent.senderId,
          })
          verifiedDm = check.verified
        } catch {
          verifiedDm = false
        }
      }
      let destinationAudience: Awaited<ReturnType<FeishuTransport['listChatMembers']>> | undefined
      if (parsedEvent.actionValue.decision === 'approve' && feishuChannel) {
        try {
          destinationAudience = await feishuChannel.listChatMembers({
            chatId: parsedEvent.actionValue.destinationChatId,
            memberIdType: 'open_id',
            tenantId: parsedEvent.tenantId,
            requireSoleAppBot: true,
          })
        } catch {
          destinationAudience = { complete: false, members: [], observedAt: new Date().toISOString() }
        }
      }
      try {
        const client = await provider.getClient(matchedTarget)
        const ack = await client.projectPublicationCardDecision({
          callbackEventId: parsedEvent.callbackEventId,
          appId: parsedEvent.appId,
          tenantId: parsedEvent.tenantId,
          chatId: parsedEvent.chatId,
          chatKind: verifiedDm ? 'dm' : 'group',
          openMessageId: parsedEvent.openMessageId,
          senderFamily: parsedEvent.senderFamily,
          senderId: parsedEvent.senderId,
          actionValue: parsedEvent.actionValue,
          ...(destinationAudience !== undefined ? { destinationAudience } : {}),
        })
        return { success: ack.ok, toast: ack.toast }
      } catch {
        return { success: false, toast: deniedToast }
      }
    }
    if (notificationSender) {
      deploymentRouteStore.setProjectPublicationHooks({
        dispatchProjectPublication: async (command) => {
          if (configuredFeishuAppId !== null && command.appId !== configuredFeishuAppId) {
            return {
              kind: 'definite_failure',
              retryable: false,
              error: `Feishu appId '${command.appId}' does not match configured ingress application`,
            }
          }
          if (!isCloudGroupChat(command.appId, command.destinationChatId)) {
            return {
              kind: 'definite_failure',
              retryable: false,
              error: `Destination '${command.destinationChatId}' is not an active bound group route on ingress`,
            }
          }
          try {
            const sent = await notificationSender.sendTextMessage({
              chatId: command.destinationChatId,
              text: command.text,
              uuid: command.idempotencyKey,
            })
            return { kind: 'sent', platformMessageId: sent.messageId }
          } catch (error) {
            if (error instanceof FeishuAmbiguousTimeoutError) {
              return { kind: 'uncertain', error: error.message }
            }
            if (error instanceof FeishuOutboundError) {
              const retryable = error.code === undefined || error.code >= 500 || error.code === 429
              return {
                kind: 'definite_failure',
                retryable,
                error: error.message,
                ...(error.code !== undefined ? { code: error.code } : {}),
              }
            }
            return {
              kind: 'uncertain',
              error: error instanceof Error ? error.message : 'Ambiguous Feishu group publication send failure',
            }
          }
        },
        fetchGroupAudience: async (query) => {
          if (!feishuChannel || (configuredFeishuAppId !== null && query.appId !== configuredFeishuAppId)) {
            return { complete: false, members: [], observedAt: new Date().toISOString() }
          }
          try {
            return await feishuChannel.listChatMembers({
              chatId: query.chatId,
              memberIdType: 'open_id',
              tenantId: query.feishuTenantId,
              requireSoleAppBot: true,
            })
          } catch {
            return { complete: false, members: [], observedAt: new Date().toISOString() }
          }
        },
        sendProjectPublicationApprovalCard: async (command) => {
          if (!feishuChannel || (configuredFeishuAppId !== null && command.appId !== configuredFeishuAppId)) {
            return null
          }
          const matched = storage.listBindings().find(row => (
            row.provider === 'feishu'
            && row.revokedAt === null
            && row.verifiedChatType !== 'group'
            && row.targetTenantId === command.tenantId
            && row.appId === command.appId
            && row.tenantId === command.feishuTenantId
            && row.senderId === command.approver.value
            && (row.senderFamily === undefined || row.senderFamily === command.approver.family)
            && !isCloudGroupChat(row.appId, row.chatId)
            && !storage.hasObservedGroupChat(row.provider, row.appId, row.tenantId, row.chatId)
          ))
          if (!matched) return null
          if (privateDmVerifier) {
            try {
              const check = await privateDmVerifier.verifyPrivateDmChat({
                chatId: matched.chatId,
                tenantId: command.feishuTenantId,
                memberIdType: command.approver.family,
                expectedMemberId: command.approver.value,
              })
              if (!check.verified) return null
            } catch {
              return null
            }
          }
          const sent = await feishuChannel.sendInteractiveCard(matched.chatId, command.card, {
            uuid: command.idempotencyKey,
          })
          return { chatId: matched.chatId, openMessageId: sent.messageId }
        },
      })
    }
    deploymentRouteStore.setScheduledDeliveryHooks({
      dispatchScheduledDelivery: async (command) => {
        if (command.channel === 'feishu') {
          if (!notificationSender) {
            return { kind: 'definite_failure', error: 'Feishu outbound sender is not configured on ingress' }
          }
          if (configuredFeishuAppId !== null && command.appId !== configuredFeishuAppId) {
            return {
              kind: 'definite_failure',
              error: `Feishu appId '${command.appId}' does not match configured ingress application`,
            }
          }
          if (command.destinationType === 'group') {
            if (!isCloudGroupChat(command.appId, command.destinationChatId)) {
              return {
                kind: 'definite_failure',
                error: `Group chat '${command.destinationChatId}' is not an active bound group route on ingress`,
              }
            }
          } else {
            const matchedBinding = storage.listBindings().find(row => (
              row.provider === 'feishu'
              && row.revokedAt === null
              && row.verifiedChatType !== 'group'
              && row.targetTenantId === command.tenantId
              && row.appId === command.appId
              && row.tenantId === command.enterpriseId
              && row.chatId === command.destinationChatId
              && !isCloudGroupChat(row.appId, row.chatId)
              && !storage.hasObservedGroupChat(row.provider, row.appId, row.tenantId, row.chatId)
            ))
            if (!matchedBinding) {
              return {
                kind: 'definite_failure',
                error: `Private DM '${command.destinationChatId}' is not an active verified Feishu binding on ingress`,
              }
            }
          }
          return scheduledDeliveryStore.runGuardedSend(
            {
              tenantId: command.tenantId,
              channel: 'feishu',
              idempotencyKey: command.idempotencyKey,
              destinationChatId: command.destinationChatId,
            },
            async () => {
              try {
                const feishuUuid = createHash('sha256').update(command.idempotencyKey).digest('hex').slice(0, 36)
                const sent = await notificationSender.sendTextMessage({
                  chatId: command.destinationChatId,
                  text: command.text,
                  uuid: feishuUuid,
                })
                return { kind: 'sent', messageId: sent.messageId }
              } catch (error) {
                if (error instanceof FeishuAmbiguousTimeoutError) {
                  return { kind: 'uncertain', error: error.message }
                }
                if (error instanceof FeishuOutboundError) {
                  return { kind: 'definite_failure', error: error.message }
                }
                return {
                  kind: 'uncertain',
                  error: error instanceof Error ? error.message : 'Ambiguous Feishu scheduled delivery failure',
                }
              }
            },
          )
        }
        if (!activeDingTalkTransport || !activeDingTalkTransport.isProactiveQualified()) {
          return {
            kind: 'definite_failure',
            error: 'DingTalk proactive delivery is not qualified or configured on ingress',
          }
        }
        if (command.destinationType === 'group') {
          if (!deploymentRouteStore.hasBoundDingTalkGroupChat(command.appId, command.destinationChatId)) {
            return {
              kind: 'definite_failure',
              error: `DingTalk group '${command.destinationChatId}' is not an active bound group route on ingress`,
            }
          }
          return scheduledDeliveryStore.runGuardedSend(
            {
              tenantId: command.tenantId,
              channel: 'dingtalk',
              idempotencyKey: command.idempotencyKey,
              destinationChatId: command.destinationChatId,
            },
            async () => {
              try {
                const accepted = await activeDingTalkTransport.sendProactiveGroupMessage(command.destinationChatId, command.text)
                return { kind: 'platform_accepted', processQueryKey: accepted.processQueryKey }
              } catch (error) {
                if (error instanceof DingTalkAmbiguousTimeoutError) {
                  return { kind: 'uncertain', error: error.message }
                }
                if (error instanceof DingTalkOutboundError) {
                  return { kind: 'definite_failure', error: error.message }
                }
                return {
                  kind: 'uncertain',
                  error: error instanceof Error ? error.message : 'Ambiguous DingTalk proactive delivery failure',
                }
              }
            },
          )
        }
        const matchedBinding = storage.listBindings().find(row => (
          row.provider === 'dingtalk'
          && row.revokedAt === null
          && row.verifiedChatType !== 'group'
          && row.targetTenantId === command.tenantId
          && row.appId === command.appId
          && row.tenantId === command.enterpriseId
          && row.chatId === command.destinationChatId
        ))
        if (!matchedBinding) {
          return {
            kind: 'definite_failure',
            error: `DingTalk private DM '${command.destinationChatId}' is not an active verified binding on ingress`,
          }
        }
        return scheduledDeliveryStore.runGuardedSend(
          {
            tenantId: command.tenantId,
            channel: 'dingtalk',
            idempotencyKey: command.idempotencyKey,
            destinationChatId: command.destinationChatId,
          },
          async () => {
            try {
              const accepted = await activeDingTalkTransport.sendProactivePrivateMessage([matchedBinding.senderId], command.text)
              return { kind: 'platform_accepted', processQueryKey: accepted.processQueryKey }
            } catch (error) {
              if (error instanceof DingTalkAmbiguousTimeoutError) {
                return { kind: 'uncertain', error: error.message }
              }
              if (error instanceof DingTalkOutboundError) {
                return { kind: 'definite_failure', error: error.message }
              }
              return {
                kind: 'uncertain',
                error: error instanceof Error ? error.message : 'Ambiguous DingTalk proactive delivery failure',
              }
            }
          },
        )
      },
    })
    deploymentRouteStore.setProjectScheduledDeliveryHooks({
      dispatchProjectScheduledDelivery: async (command) => {
        if (command.channel === 'feishu') {
          if (!notificationSender) {
            return { kind: 'definite_failure', error: 'Feishu outbound sender is not configured on ingress' }
          }
          if (configuredFeishuAppId !== null && command.appId !== configuredFeishuAppId) {
            return {
              kind: 'definite_failure',
              error: `Feishu appId '${command.appId}' does not match configured ingress application`,
            }
          }
          if (command.destinationType === 'group') {
            const matchedGroup = deploymentRouteStore.findActiveGroupRouteForProject(
              command.appId,
              command.destinationChatId,
              command.projectCode,
            )
            if (!matchedGroup) {
              return {
                kind: 'definite_failure',
                error: `Feishu group '${command.destinationChatId}' is not an active bound group route for project '${command.projectCode}' on ingress`,
              }
            }
          } else {
            const matchedBinding = storage.listBindings().find(row => (
              row.provider === 'feishu'
              && row.revokedAt === null
              && row.verifiedChatType !== 'group'
              && row.targetTenantId === command.tenantId
              && row.appId === command.appId
              && row.tenantId === command.enterpriseId
              && row.chatId === command.destinationChatId
              && !isCloudGroupChat(row.appId, row.chatId)
              && !storage.hasObservedGroupChat(row.provider, row.appId, row.tenantId, row.chatId)
            ))
            if (!matchedBinding) {
              return {
                kind: 'definite_failure',
                error: `Private DM '${command.destinationChatId}' is not an active verified Feishu binding on ingress`,
              }
            }
          }
          return projectScheduledDeliveryStore.runGuardedSend(
            {
              tenantId: command.tenantId,
              projectCode: command.projectCode,
              dispatchId: command.dispatchId,
              occurrenceKey: command.occurrenceKey,
              executionIdentityId: command.executionIdentityId,
              channel: 'feishu',
              idempotencyKey: command.idempotencyKey,
              destinationChatId: command.destinationChatId,
              destinationType: command.destinationType,
            },
            async () => {
              try {
                const feishuUuid = createHash('sha256').update(command.idempotencyKey).digest('hex').slice(0, 36)
                const sent = await notificationSender.sendTextMessage({
                  chatId: command.destinationChatId,
                  text: command.text,
                  uuid: feishuUuid,
                })
                return { kind: 'sent', messageId: sent.messageId }
              } catch (error) {
                if (error instanceof FeishuAmbiguousTimeoutError) {
                  return { kind: 'uncertain', error: error.message }
                }
                if (error instanceof FeishuOutboundError) {
                  return { kind: 'definite_failure', error: error.message }
                }
                return {
                  kind: 'uncertain',
                  error: error instanceof Error ? error.message : 'Ambiguous Feishu project scheduled delivery failure',
                }
              }
            },
          )
        }
        if (!activeDingTalkTransport || !activeDingTalkTransport.isProactiveQualified()) {
          return {
            kind: 'definite_failure',
            error: 'DingTalk proactive delivery is not qualified or configured on ingress',
          }
        }
        if (command.destinationType === 'group') {
          const matchedDtGroup = deploymentRouteStore.findActiveDingTalkGroupRouteForProject(
            command.appId,
            command.enterpriseId,
            command.destinationChatId,
            command.projectCode,
          )
          if (!matchedDtGroup) {
            return {
              kind: 'definite_failure',
              error: `DingTalk group '${command.destinationChatId}' is not an active bound group route for project '${command.projectCode}' on ingress`,
            }
          }
          return projectScheduledDeliveryStore.runGuardedSend(
            {
              tenantId: command.tenantId,
              projectCode: command.projectCode,
              dispatchId: command.dispatchId,
              occurrenceKey: command.occurrenceKey,
              executionIdentityId: command.executionIdentityId,
              channel: 'dingtalk',
              idempotencyKey: command.idempotencyKey,
              destinationChatId: command.destinationChatId,
              destinationType: 'group',
            },
            async () => {
              try {
                const accepted = await activeDingTalkTransport.sendProactiveGroupMessage(command.destinationChatId, command.text)
                return { kind: 'platform_accepted', processQueryKey: accepted.processQueryKey }
              } catch (error) {
                if (error instanceof DingTalkAmbiguousTimeoutError) {
                  return { kind: 'uncertain', error: error.message }
                }
                if (error instanceof DingTalkOutboundError) {
                  return { kind: 'definite_failure', error: error.message }
                }
                return {
                  kind: 'uncertain',
                  error: error instanceof Error ? error.message : 'Ambiguous DingTalk project scheduled delivery failure',
                }
              }
            },
          )
        }
        const matchedBinding = storage.listBindings().find(row => (
          row.provider === 'dingtalk'
          && row.revokedAt === null
          && row.verifiedChatType !== 'group'
          && row.targetTenantId === command.tenantId
          && row.appId === command.appId
          && row.tenantId === command.enterpriseId
          && row.chatId === command.destinationChatId
        ))
        if (!matchedBinding) {
          return {
            kind: 'definite_failure',
            error: `DingTalk private DM '${command.destinationChatId}' is not an active verified binding on ingress`,
          }
        }
        return projectScheduledDeliveryStore.runGuardedSend(
          {
            tenantId: command.tenantId,
            projectCode: command.projectCode,
            dispatchId: command.dispatchId,
            occurrenceKey: command.occurrenceKey,
            executionIdentityId: command.executionIdentityId,
            channel: 'dingtalk',
            idempotencyKey: command.idempotencyKey,
            destinationChatId: command.destinationChatId,
            destinationType: 'p2p',
          },
          async () => {
            try {
              const accepted = await activeDingTalkTransport.sendProactivePrivateMessage([matchedBinding.senderId], command.text)
              return { kind: 'platform_accepted', processQueryKey: accepted.processQueryKey }
            } catch (error) {
              if (error instanceof DingTalkAmbiguousTimeoutError) {
                return { kind: 'uncertain', error: error.message }
              }
              if (error instanceof DingTalkOutboundError) {
                return { kind: 'definite_failure', error: error.message }
              }
              return {
                kind: 'uncertain',
                error: error instanceof Error ? error.message : 'Ambiguous DingTalk project scheduled delivery failure',
              }
            }
          },
        )
      },
    })
    if (config.publication || (feishuChannel !== undefined && routeCoordinatedTenants.length > 0)) {
      if (!feishuChannel) throw new Error('Stage 3 publication requires the Feishu channel')
      const channel = feishuChannel
      const primaryTenant = routeCoordinatedTenants[0]
      const pubConfig = config.publication ?? {
        targetTenantId: primaryTenant ?? '',
        expectedAppId: config.channel?.kind === 'feishu' ? config.channel.appId : '',
        expectedTenantId: '__dynamic__',
        memberIdType: 'open_id' as const,
        locale: 'zh' as const,
        maxPendingCallbacks: 32,
        maxPromptsPerPoll: 8,
      }
      const extraTenants = routeCoordinatedTenants.filter(tid => tid !== pubConfig.targetTenantId)
      publicationBridge = new PublicationIngressBridge({
        config: pubConfig,
        storage,
        getClient: tenant => provider.getClient(tenant),
        listChatMembers: request => channel.listChatMembers({ ...request, requireSoleAppBot: true }),
        sendInteractiveCard: (chatId, card, options) => channel.sendInteractiveCard(chatId, card, options),
        sendTextMessage: request => channel.sendTextMessage(request),
        ...(extraTenants.length > 0 ? { additionalTargetTenantIds: extraTenants } : {}),
        ...(config.publication === undefined
          ? {
            resolveExpectedTenantId: resolveCloudExpectedTenantId,
            shouldPollTenant: (targetTenantId: string): boolean => {
              const state = deploymentRouteStore.getTenantState(targetTenantId)
              if (state !== undefined && (state.activeIngressEnabled || state.activeGroupRoute !== null)) return true
              return storage.listBindings().some(row => row.targetTenantId === targetTenantId && row.revokedAt === null)
            },
          }
          : {}),
        isGroupChat: isCloudGroupChat,
      })
    }
    ingress = new IngressService({
      maxStoredDeliveries: config.maxStoredDeliveries, maxPendingAdmissions: config.maxPendingAdmissions,
      maxPromptBytes: config.maxPromptBytes, maxReplyBytes: config.maxReplyBytes,
      maxEventAgeMs: config.maxEventAgeMs, maxFutureSkewMs: config.maxFutureSkewMs,
      maxOutboxAttempts: config.maxOutboxAttempts,
    }, storage, provider, sender, projectGroup, audienceLookup, publicationBridge, privateDmVerifier)
    ingress.attachDeploymentRouteStore(
      deploymentRouteStore,
      defaultOperators,
      scheduledDeliveryStore,
      projectScheduledDeliveryStore,
    )
    if (feishuChannel) {
      ingress.attachAttachmentDownloader(
        feishuChannel,
        config.channel?.kind === 'feishu' ? { maxAttachmentBytes: config.channel.maxAttachmentBytes } : undefined,
      )
    }
    if (managedDingTalk && managedDingTalk.senderId !== undefined && managedDingTalk.conversationId !== undefined) {
      const { clientId, corpId, conversationId, senderId, targetTenantId } = managedDingTalk
      const operatorId = defaultOperators[targetTenantId]
      if (operatorId === undefined) throw new Error('Cloud DingTalk tenant has no default operator')
      ingress.attachManagedDingTalkBinding({
        provider: 'dingtalk', appId: clientId, tenantId: corpId, chatId: conversationId, senderId, targetTenantId,
        bindingKey: encodeOperatorBindingKey('dingtalk', clientId, corpId, conversationId, senderId),
        operatorId, authorizedAt: new Date().toISOString(), revokedAt: null,
      })
    }
    const boundIngress = ingress
    deploymentRouteStore.setDmBindingHooks({
      activateParticipantDmBinding: async (command) => {
        const providerKind = command.provider ?? 'feishu'
        if (
          (providerKind === 'feishu' && isCloudGroupChat(command.appId, command.dmChatId))
          || (providerKind === 'dingtalk' && deploymentRouteStore.hasBoundDingTalkGroupChat(command.appId, command.dmChatId))
          || storage.hasObservedGroupChat(providerKind, command.appId, command.feishuTenantId, command.dmChatId)
        ) {
          throw new Error('Refused participant private DM binding on a group chat')
        }
        const bindingKey = encodeOperatorBindingKey(
          providerKind,
          command.appId,
          command.feishuTenantId,
          command.dmChatId,
          command.senderId,
        )
        const status = await boundIngress.activatePairedBinding({
          bindingKey,
          operatorId: command.operatorId,
          targetTenantId: command.tenantId,
          provider: providerKind,
          appId: command.appId,
          tenantId: command.feishuTenantId,
          chatId: command.dmChatId,
          senderId: command.senderId,
          ...(providerKind === 'feishu' ? { senderFamily: command.senderFamily } : {}),
          verifiedChatType: 'p2p',
          authorizedAt: command.authorizedAt,
          revokedAt: null,
        })
        return { status, bindingKey }
      },
      revokeParticipantDmBinding: async ({ tenantId, bindingKey }) => {
        const existing = storage.getBinding(bindingKey)
        if (!existing) return { revoked: true }
        if (existing.targetTenantId !== tenantId) {
          throw new Error('Binding belongs to a different tenant')
        }
        if (existing.revokedAt !== null) return { revoked: true }
        await boundIngress.revokeBinding(bindingKey)
        return { revoked: true }
      },
    })
    if ((config.channel?.kind === 'feishu' || activeDingTalkTransport !== undefined) && routeCoordinatedTenants.length > 0) {
      ingress.attachGroupBindingChallengeIntake({
        handleGroupBindingChallenge: async (event) => {
          if (event.provider === 'dingtalk') {
            if (extractDingTalkGroupChallengeCode(event.text) === undefined) return { handled: false }
            const botMentioned = event.isInAtList === true
              || (event.chatbotUserId !== undefined && (event.atUserIds ?? []).includes(event.chatbotUserId))
            const sender = {
              provider: 'dingtalk' as const,
              appId: event.appId,
              tenantId: event.tenantId,
              family: 'user_id' as const,
              value: event.senderId,
            }
            for (const tenantId of routeCoordinatedTenants) {
              const client = await provider.getClient(parseTargetTenantId(tenantId))
              const result = await client.consumeGroupBindingChallenge({
                provider: 'dingtalk',
                appId: event.appId,
                tenantId: event.tenantId,
                chatId: event.chatId,
                chatType: event.chatType,
                sender,
                botMentioned,
                text: event.text,
                eventId: event.eventId,
              })
              if (result.matched && result.challengeId !== undefined) {
                if (activeDingTalkTransport && event.replyRoute && event.replyRoute.expiresAt > Date.now()) {
                  await activeDingTalkTransport.sendSessionWebhookReply(
                    event.replyRoute.url,
                    '已收到钉钉群绑定验证口令，请等待管理员在桌面端确认授权。',
                  ).catch(() => undefined)
                }
                return { handled: true, requestId: `dingtalk-group-bind:${result.challengeId}`, duplicate: false }
              }
            }
            return { handled: false }
          }
          if (!botOpenId) return { handled: false }
          if (extractGroupChallengeCode(event.text) === undefined) return { handled: false }
          const botMentioned = classifyGroupMention(event.mentions ?? [], botOpenId) === 'bound-bot'
          const sender = {
            provider: 'feishu' as const,
            appId: event.appId,
            tenantId: event.tenantId,
            family: event.senderFamily ?? ('open_id' as const),
            value: event.senderId,
          }
          for (const tenantId of routeCoordinatedTenants) {
            const client = await provider.getClient(parseTargetTenantId(tenantId))
            const result = await client.consumeGroupBindingChallenge({
              provider: 'feishu',
              appId: event.appId,
              tenantId: event.tenantId,
              chatId: event.chatId,
              chatType: event.chatType,
              sender,
              ...(event.senderIds !== undefined ? { senderIds: event.senderIds } : {}),
              botMentioned,
              text: event.text,
              eventId: event.eventId,
            })
            if (result.matched && result.challengeId !== undefined) {
              return { handled: true, requestId: `group-bind:${result.challengeId}`, duplicate: false }
            }
          }
          return { handled: false }
        },
      })
      ingress.attachParticipantVerificationChallengeIntake({
        handleParticipantVerificationChallenge: async (event) => {
          if (event.chatType !== 'p2p') return { handled: false }
          if (event.provider === 'dingtalk') {
            if (extractDingTalkParticipantChallengeCode(event.text) === undefined) return { handled: false }
            if (
              deploymentRouteStore.hasBoundDingTalkGroupChat(event.appId, event.chatId)
              || storage.hasObservedGroupChat('dingtalk', event.appId, event.tenantId, event.chatId)
            ) {
              return { handled: false }
            }
            const sender = {
              provider: 'dingtalk' as const,
              appId: event.appId,
              tenantId: event.tenantId,
              family: 'user_id' as const,
              value: event.senderId,
            }
            for (const tenantId of routeCoordinatedTenants) {
              const client = await provider.getClient(parseTargetTenantId(tenantId))
              const result = await client.consumeParticipantVerificationChallenge({
                provider: 'dingtalk',
                appId: event.appId,
                tenantId: event.tenantId,
                chatId: event.chatId,
                chatType: event.chatType,
                sender,
                ...(event.senderStaffId !== undefined ? { senderStaffId: event.senderStaffId } : {}),
                text: event.text,
                eventId: event.eventId,
              })
              if (result.matched && result.challengeId !== undefined) {
                if (activeDingTalkTransport && event.replyRoute && event.replyRoute.expiresAt > Date.now()) {
                  await activeDingTalkTransport.sendSessionWebhookReply(
                    event.replyRoute.url,
                    '已收到钉钉私聊身份验证口令，请等待管理员在桌面端确认授权。',
                  ).catch(() => undefined)
                }
                return { handled: true, requestId: `dingtalk-participant-verify:${result.challengeId}`, duplicate: false }
              }
            }
            return { handled: false }
          }
          if (extractParticipantChallengeCode(event.text) === undefined) return { handled: false }
          if (
            isCloudGroupChat(event.appId, event.chatId)
            || storage.hasObservedGroupChat(event.provider, event.appId, event.tenantId, event.chatId)
          ) {
            return { handled: false }
          }
          const preferredFamily = event.senderIds?.open_id ? 'open_id' as const : (event.senderFamily ?? ('open_id' as const))
          const preferredId = event.senderIds?.open_id ?? event.senderId
          if (privateDmVerifier) {
            const verified = await privateDmVerifier.verifyPrivateDmChat({
              chatId: event.chatId,
              tenantId: event.tenantId,
              memberIdType: preferredFamily,
              expectedMemberId: preferredId,
            })
            if (!verified.verified) return { handled: false }
          }
          const sender = {
            provider: 'feishu' as const,
            appId: event.appId,
            tenantId: event.tenantId,
            family: preferredFamily,
            value: preferredId,
          }
          for (const tenantId of routeCoordinatedTenants) {
            const client = await provider.getClient(parseTargetTenantId(tenantId))
            const result = await client.consumeParticipantVerificationChallenge({
              provider: 'feishu',
              appId: event.appId,
              tenantId: event.tenantId,
              chatId: event.chatId,
              chatType: event.chatType,
              sender,
              ...(event.senderIds !== undefined ? { senderIds: event.senderIds } : {}),
              text: event.text,
              eventId: event.eventId,
            })
            if (result.matched && result.challengeId !== undefined) {
              if (feishuChannel) {
                await feishuChannel.sendTextMessage({
                  chatId: event.chatId,
                  text: '已收到私聊身份验证口令，请等待管理员在桌面端确认授权。',
                }).catch(() => undefined)
              }
              return { handled: true, requestId: `participant-verify:${result.challengeId}`, duplicate: false }
            }
          }
          return { handled: false }
        },
      })
    }
    headlessCardChannel = registerSharedCardChannel({
      ctx,
      channel: config.channel,
      feishuChannel,
      allowedTargetTenantIds: new Set(Object.keys(config.tenants)),
      workspace: config.cardChannelWorkspace ?? config.stateDirectory,
      maxCardBytes: config.interactions?.maxCardBytes ?? 32768,
      explicitBindingKey: config.cardChannelBindingKey,
      storage,
      ingress,
      cardConsumers,
      isClosed: () => closed,
    })
    if (config.interactions) {
      if (!feishuChannel) throw new Error('Interactive card publisher is unavailable')
      const publisher = feishuChannel
      interactions = new InteractionIngress(await facility.open(publishedInteractionDomain), config.interactions,
        storage, ingress, tenant => provider.getClient(tenant), (chatId, card) => publisher.sendInteractiveCard(chatId, card))
    }
    if (config.ownerNotices?.enabled) {
      const ownerSender = feishuChannel ?? deps.ownerNoticeSender
      if (!ownerSender) throw new Error('Owner notifications require an active Feishu channel')
      const noticeCfg = config.ownerNotices
      if (!noticeCfg.handoffDirectory || !noticeCfg.bindingKey || !noticeCfg.operatorId || !noticeCfg.targetTenantId) {
        throw new Error('Owner notification configuration is incomplete')
      }
      assertTrustedHandoffDirectory(noticeCfg.handoffDirectory, noticeCfg.expectedProducerUid)
      noticeSqlite = new SqliteStorageBackend({ path: join(config.stateDirectory, 'owner-notices.sqlite'), journalMode: 'wal' })
      const noticeBackendKey = `sqlite:im-owner-notices:${config.ingressId}`
      unregisterNoticeBackend = ctx.storage.backend.register(noticeBackendKey, noticeSqlite)
      const noticeFacility = new DomainFacility(ctx, { backend: noticeBackendKey, routes: {} })
      const noticeStorage = new OwnerNoticeStorage(await noticeFacility.open(ownerNoticeDomainSpec))
      await noticeStorage.reconcileInFlightNotices()
      const expectedBinding: ExpectedOwnerBinding = {
        bindingKey: noticeCfg.bindingKey,
        operatorId: noticeCfg.operatorId,
        targetTenantId: noticeCfg.targetTenantId,
        appId: noticeCfg.feishuAppId ?? (config.channel?.kind === 'feishu' ? config.channel.appId : undefined),
        chatId: noticeCfg.feishuChatId,
      }
      const noticeDispatcher = new OwnerNoticeDispatcher(
        noticeStorage,
        ownerSender,
        key => storage.getBinding(key),
        expectedBinding,
      )
      ownerNoticesService = new OwnerNoticeHandoffService({
        handoffDirectory: noticeCfg.handoffDirectory,
        expectedProducerUid: noticeCfg.expectedProducerUid,
        retentionDays: noticeCfg.retentionDays,
        maxNoticeBytes: noticeCfg.maxNoticeBytes,
        maxPendingNotices: noticeCfg.maxPendingNotices,
        maxIngestPerCycle: noticeCfg.maxIngestPerCycle,
        maxSendsPerCycle: noticeCfg.maxSendsPerCycle,
        shouldStop: isShuttingDown,
        expectedBinding,
        storage: noticeStorage,
        // proxy-exempt: the owner notice queue delegates HTTP delivery to the configured Feishu sender.
        dispatcher: noticeDispatcher,
        resolveBinding: key => storage.getBinding(key),
        onWarning: (message, error) => {
          if (!isShuttingDown()) ctx.logger.warn(message, error)
        },
      })
    }
    ctx.provide('imIngress', ingress)
    if (configuredFeishuAppId !== null && feishuChannel && deploymentRouteStore.isFeishuAppReleased(configuredFeishuAppId)) {
      feishuChannel.suspendWithoutStarting()
    } else {
      await transport?.start()
    }
    if (cloudDingTalkTransport) {
      try {
        await cloudDingTalkTransport.start()
      } catch (error) {
        if (!(error instanceof Error)) throw error
        ctx.logger.warn('Cloud DingTalk Stream listener is stopped')
      }
    }
    const service = ingress
    if (config.dispatchIntervalMs > 0 && appReady && appExit) {
      const noticePoller = ownerNoticesService
      const noticeIntervalMs = config.ownerNotices?.pollIntervalMs ?? 5000
      cancelReady = appReady.onReady(() => {
        if (closed || pump) return
        pump = runIngressDispatchLoop({
          signal: abort.signal,
          isShuttingDown,
          dispatchIntervalMs: config.dispatchIntervalMs,
          audienceRefreshIntervalMs: config.audienceRefreshIntervalMs,
          hasProjectGroup: () => service.hasActiveGroupRoute(),
          runPass: runIngressDispatchPass,
          dispatchPending: () => service.dispatchPending(),
          pollPending: () => {
            const interactionPoll = interactions
            const pubPoll = publicationBridge
            return interactionPoll === undefined && pubPoll === undefined
              ? undefined
              : async () => {
                await interactionPoll?.pollPending()
                await pubPoll?.pollPending()
              }
          },
          syncGroupAudience: () => service.syncGroupAudience(),
          logLabel: 'IM ingress',
          warn: (message, error) => {
            if (error !== undefined) ctx.logger.warn(message, error)
            else ctx.logger.warn(message)
          },
        })
        void pump.catch((error: unknown) => {
          if (closed) return
          ctx.logger.error('IM ingress dispatch failed', error)
          emitFatalDiagnostic('im-ingress', 'IM ingress dispatch failed', error)
          appExit(1)
        })
        if (noticePoller && !noticePump) {
          noticePump = (async () => {
            while (!abort.signal.aborted) {
              try {
                await noticePoller.pollOnce()
              } catch (error) {
                if (!isShuttingDown()) ctx.logger.warn('Owner notice handoff poll failed', error)
              }
              if (isShuttingDown()) break
              try { await delay(noticeIntervalMs, undefined, { signal: abort.signal }) }
              catch (error) { if (!(error instanceof Error && error.name === 'AbortError')) throw error }
            }
          })()
        }
      })
    }
  } catch (error) {
    emitFatalDiagnostic('im-ingress', 'IM ingress startup failed', error)
    try { await cleanup() } catch (cleanupError) { throw new AggregateError([error, cleanupError], 'IM ingress startup failed') }
    throw error
  }
}
