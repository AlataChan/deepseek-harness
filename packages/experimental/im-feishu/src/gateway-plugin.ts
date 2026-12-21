/**
 * Opt-in M1 single-daemon IM gateway plugin: co-locates Feishu/DingTalk ingress
 * and in-process tenant dispatch behind one `dsh --profile` process with systemd
 * readiness/watchdog, EX_CONFIG (78) permanent-config exit, boot/heartbeat
 * lifecycle sentinel, and a permissioned read-only Unix operator socket.
 *
 * Security note: co-locating ingress and runtime inside one OS process merges
 * platform (`FEISHU_APP_SECRET`) and model (`DEEPSEEK_API_KEY`) credentials into
 * one UID/address space. Keep the two-process M0 profile when OS-level credential
 * separation is required.
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu/gateway
 */

import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { z } from 'zod'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-cmdline'
import type { SqliteStorageBackend } from '@deepseek-ai/dsh-storage-sqlite'
import type { DingTalkTransport, DingTalkTransportDependencies } from '@deepseek-ai/dsh-experimental-im-dingtalk'
import {
  encodeOperatorBindingKey,
  operatorBindingSchema,
  type IngressStorage,
  type OperatorBindingRecord,
} from './storage.ts'
import {
  IngressService,
  type FirstDmPairingIntake,
  type ImReplySender,
  type TenantDeliveryClient,
  type TenantIpcClientProvider,
} from './ingress.ts'
import type { FirstDmPairingGatewayDeps } from './first-dm-pairing.ts'
import {
  imChannelConfigSchema,
  runIngressDispatchPass,
} from './ingress-plugin.ts'
import {
  buildPlatformTransport,
  openIngressStorage,
  registerSharedCardChannel,
  routeSharedFeishuCardAction,
  runIngressDispatchLoop,
} from './ingress-bootstrap.ts'
import { emitFatalDiagnostic } from './fatal-diagnostics.ts'
import type { TenantIpcClient, TenantRuntimeIpcHandler } from './ipc.ts'
import { InteractionIngress, interactionIngressConfigSchema, publishedInteractionDomain } from './interaction-ingress.ts'
import { CardConsumers, type CardCallbackResult, type NormalizedFeishuCardAction } from './card-channel.ts'
import type { DurableHeadlessCardChannel } from './headless-card-channel.ts'
import { releaseAfterQuiescence } from './shutdown-barrier.ts'
import { ImWriterLease } from './writer-lease.ts'
import type { FeishuTransport, FeishuTransportDependencies } from './feishu-transport.ts'
import type { IngressDurableAcceptor, TargetTenantId } from './types.ts'
import type { TenantRuntimeService } from './runtime-service.ts'
import { SessionFlushClosedError, SessionFlushDetachedError } from './session-provider.ts'
import { EX_CONFIG, SystemdNotifier, systemdNotifyConfigSchema, type SystemdNotifyEnvironment, type SystemdNotifyTransport } from './systemd-notify.ts'
import { LifecycleLedger, lifecycleLedgerConfigSchema, type LifecycleLedgerProbes } from './lifecycle-ledger.ts'
import {
  OperatorSocketServer,
  formatRedactedOutbox,
  operatorSocketConfigSchema,
  type RedactedHealthSnapshot,
} from './operator-socket.ts'
import { classifyGroupMention } from './group-mention.ts'
import { extractGroupChallengeCode } from './cloud-deployment-store.ts'
import { isPublicationApprovalCardAction } from './publication-card.ts'
import { PublicationIngressBridge } from './publication-ingress.ts'
import {
  IngressDeploymentRouteStore,
  IngressRouteIpcServer,
  ingressDeploymentRouteDomainSpec,
} from './ingress-route-state.ts'

function isBenignSessionFlush(error: unknown): boolean {
  if (error instanceof SessionFlushDetachedError || error instanceof SessionFlushClosedError) return true
  // runtime-plugin and gateway-plugin are bundled separately; match by closed class name across bundle boundaries.
  return error instanceof Error
    && (error.name === 'SessionFlushDetachedError' || error.name === 'SessionFlushClosedError')
}

function isOnlyBenignSessionFlush(error: unknown): boolean {
  if (isBenignSessionFlush(error)) return true
  return error instanceof AggregateError && error.errors.length > 0 && error.errors.every(isOnlyBenignSessionFlush)
}

/** Permanent configuration error that maps to BSD `EX_CONFIG` (exit code 78). */
export class GatewayConfigError extends Error {
  /** Exit status passed to systemd (`RestartPreventExitStatus=78`). */
  readonly exitCode = EX_CONFIG

  /**
   * @param message - Redacted configuration error summary.
   * @param options - Optional underlying cause.
   */
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'GatewayConfigError'
  }
}

/** Handle provided on `ctx.imGateway` for read-only inspection and tests. */
export interface ImGatewayHandle {
  readonly ingress: IngressService
  readonly ledger: LifecycleLedger
  readonly notifier: SystemdNotifier
  readonly operatorSocket: OperatorSocketServer | undefined
  readonly getHealth: () => RedactedHealthSnapshot
}

/**
 * Optional Cordis seam providing external platform I/O fixtures for keyless qualification
 * while keeping the shipped `im-gateway` package entry, channel schema, and `FeishuTransport` intact.
 */
export interface ImGatewayExternalFixture {
  readonly feishu?: FeishuTransportDependencies | undefined
  readonly dingtalk?: DingTalkTransportDependencies | undefined
  readonly onIngressReady?: ((handle: ImGatewayHandle) => void) | undefined
  readonly onPairingApprovalStep?: FirstDmPairingGatewayDeps['onApprovalStepPersisted'] | undefined
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    imGateway: ImGatewayHandle
    imGatewayExternalFixture?: ImGatewayExternalFixture
  }
}

export const name = 'im-gateway'
export const inject = ['storage', 'imRuntime']

/** Validated single-daemon gateway configuration. */
export const gatewayPluginConfigSchema = z.object({
  gatewayId: z.string().min(1).default('im-gateway-single-daemon'),
  ingressStateDirectory: z.string().min(1),
  targetTenantId: z.string().min(1),
  operatorBindings: z.array(operatorBindingSchema).optional(),
  /** Raw JSON string (e.g. from `DSH_IM_OPERATOR_BINDINGS`) parsed inside `apply()` so malformed JSON exits `78`. */
  operatorBindingsJson: z.string().optional(),
  channel: imChannelConfigSchema.optional(),
  interactions: interactionIngressConfigSchema.optional(),
  /** Canonical workspace path advertised on the shared `cardChannel` service when Feishu is enabled. */
  cardChannelWorkspace: z.string().min(1).optional(),
  /** Optional explicit durable binding key scoping the shared headless `cardChannel` recipient. */
  cardChannelBindingKey: z.string().min(1).optional(),
  /** Optional permissioned local Unix socket serving tenant-to-ingress route prepare/commit/inspect commands. */
  routeIpcSocketPath: z.string().min(1).optional(),
  /** Optional POSIX mode (`0o600` same-user or `0o660` per-tenant group) for `routeIpcSocketPath`. */
  routeIpcSocketMode: z.union([z.literal(0o600), z.literal(0o660)]).optional(),
  /** Optional required per-tenant GID for `routeIpcSocketPath` when serving cross-user `0o660` route IPC. */
  routeIpcTrustedClientGid: z.number().int().nonnegative().optional(),
  operatorSocket: operatorSocketConfigSchema.optional(),
  systemd: systemdNotifyConfigSchema.optional(),
  lifecycle: lifecycleLedgerConfigSchema.optional(),
  maxStoredDeliveries: z.number().int().positive().default(10000),
  maxPendingAdmissions: z.number().int().positive().default(128),
  maxPromptBytes: z.number().int().positive().default(65536),
  maxReplyBytes: z.number().int().positive().default(65536),
  maxEventAgeMs: z.number().int().positive().default(300000),
  maxFutureSkewMs: z.number().int().nonnegative().default(60000),
  maxOutboxAttempts: z.number().int().positive().default(5),
  dispatchIntervalMs: z.number().int().nonnegative().default(1000),
  audienceRefreshIntervalMs: z.number().int().positive().default(15000),
  shutdownTimeoutMs: z.number().int().positive().max(2147483647).default(10000),
}).strict().superRefine((cfg, ctx) => {
  if ((cfg.routeIpcSocketMode !== undefined || cfg.routeIpcTrustedClientGid !== undefined)
    && cfg.routeIpcSocketPath === undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['routeIpcSocketPath'],
      message: 'routeIpcSocketMode and routeIpcTrustedClientGid require routeIpcSocketPath',
    })
  }
  if (cfg.routeIpcSocketMode === 0o660 && cfg.routeIpcTrustedClientGid === undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['routeIpcTrustedClientGid'],
      message: 'routeIpcSocketMode 0o660 requires routeIpcTrustedClientGid',
    })
  }
})

/** Raw single-daemon configuration before default resolution. */
export type GatewayPluginRawConfig = z.input<typeof gatewayPluginConfigSchema>
/** Resolved single-daemon configuration. */
export type GatewayPluginConfig = z.output<typeof gatewayPluginConfigSchema>

/** Explicit dependencies injected by unit tests or keyless Linux qualifiers. */
export interface GatewayPluginDependencies {
  readonly replySender?: ImReplySender | undefined
  readonly feishu?: FeishuTransportDependencies | undefined
  readonly dingtalk?: DingTalkTransportDependencies | undefined
  readonly systemdEnv?: SystemdNotifyEnvironment | undefined
  readonly systemdTransport?: SystemdNotifyTransport | undefined
  readonly lifecycleProbes?: LifecycleLedgerProbes | undefined
  readonly onIngressReady?: ((handle: ImGatewayHandle) => void) | undefined
  readonly onPairingApprovalStep?: FirstDmPairingGatewayDeps['onApprovalStepPersisted'] | undefined
}

/** Combined in-process delivery and interaction client for co-located single-daemon execution. */
export type InProcessTenantClient = TenantDeliveryClient
  & Pick<TenantIpcClient, 'listInteractions' | 'answerInteraction' | 'publicationAction'>

/**
 * Create a direct in-process tenant client delegating to the co-located `TenantRuntimeService`
 * and optional `TenantRuntimeIpcHandler` (for live tool approvals and structured questions).
 *
 * @param runtime - Co-located tenant runtime service from `ctx.imRuntime`.
 * @param handler - Optional interaction-capable IPC handler from `ctx.imRuntimeHandler`.
 * @returns Strongly typed delivery and interaction client matching `TenantIpcClient`'s surface.
 */
export function createInProcessTenantClient(
  runtime: TenantRuntimeService,
  handler: Pick<TenantRuntimeIpcHandler, 'handleListInteractions' | 'handleAnswerInteraction'> = {},
): InProcessTenantClient {
  return {
    submitDelivery(params) {
      return runtime.handleSubmitDelivery({
        id: randomUUID(),
        type: 'submit_delivery',
        deliveryKey: params.deliveryKey,
        requestId: params.requestId,
        operatorId: params.operatorId,
        prompt: params.prompt,
        sessionId: params.sessionId,
        clientTimeZone: params.clientTimeZone,
        ...(params.quotedMessageId !== undefined ? { quotedMessageId: params.quotedMessageId } : {}),
        ...(params.quotedDeliveryKey !== undefined ? { quotedDeliveryKey: params.quotedDeliveryKey } : {}),
        ...(params.groupAudience !== undefined ? { groupAudience: params.groupAudience } : {}),
        ...(params.requesterDmChatId !== undefined ? { requesterDmChatId: params.requesterDmChatId } : {}),
        ...(params.deploymentGeneration !== undefined ? { deploymentGeneration: params.deploymentGeneration } : {}),
      })
    },
    getDelivery(deliveryKey, sessionId) {
      return runtime.handleGetDelivery({
        id: randomUUID(),
        type: 'get_delivery',
        deliveryKey,
        sessionId,
      })
    },
    cancelDelivery(deliveryKey) {
      return runtime.handleCancelDelivery({
        id: randomUUID(),
        type: 'cancel_delivery',
        deliveryKey,
      })
    },
    routeCommand(params) {
      return runtime.handleRouteCommand({
        id: randomUUID(),
        type: 'route_command',
        ...params,
      })
    },
    authorizeResult(params) {
      return runtime.handleAuthorizeResult({
        id: randomUUID(),
        type: 'authorize_result',
        deliveryKey: params.deliveryKey,
        sessionId: params.sessionId,
        ...(params.purpose !== undefined ? { purpose: params.purpose } : {}),
        ...(params.groupAudience !== undefined ? { groupAudience: params.groupAudience } : {}),
        ...(params.requesterDmChatId !== undefined ? { requesterDmChatId: params.requesterDmChatId } : {}),
      })
    },
    syncGroupAudience(params) {
      return runtime.handleSyncGroupAudience({
        id: randomUUID(),
        type: 'sync_group_audience',
        chatId: params.chatId,
        observation: params.observation,
      })
    },
    settleResult(params) {
      return runtime.handleSettleResult({
        id: randomUUID(),
        type: 'settle_result',
        deliveryKey: params.deliveryKey,
        outcome: params.outcome,
        messageId: params.messageId,
        ...(params.purpose !== undefined ? { purpose: params.purpose } : {}),
      })
    },
    async publicationAction(action) {
      const ack = await runtime.handlePublicationAction({
        id: randomUUID(),
        type: 'publication_action',
        action,
      })
      return ack.result
    },
    consumeGroupBindingChallenge(params) {
      return runtime.handleGroupBindingChallenge({
        id: randomUUID(),
        type: 'group_binding_challenge',
        appId: params.appId,
        tenantId: params.tenantId,
        chatId: params.chatId,
        chatType: params.chatType,
        sender: params.sender,
        ...(params.senderIds !== undefined ? { senderIds: params.senderIds } : {}),
        botMentioned: params.botMentioned,
        text: params.text,
        eventId: params.eventId,
      })
    },
    listInteractions(deliveryKey, operatorId) {
      if (!handler.handleListInteractions) {
        return Promise.resolve({
          id: randomUUID(),
          type: 'list_interactions_ack',
          deliveryKey,
          approvals: [],
          questions: [],
        })
      }
      return handler.handleListInteractions({
        id: randomUUID(),
        type: 'list_interactions',
        deliveryKey,
        operatorId,
      })
    },
    answerInteraction(params) {
      if (!handler.handleAnswerInteraction) {
        return Promise.resolve({
          id: randomUUID(),
          type: 'answer_interaction_ack',
          accepted: false,
        })
      }
      return handler.handleAnswerInteraction({
        id: randomUUID(),
        type: 'answer_interaction',
        ...params,
      })
    },
  }
}

function parseConfiguredBindings(
  direct: readonly OperatorBindingRecord[] | undefined,
  rawJson: string | undefined,
  targetTenantId: string,
): readonly OperatorBindingRecord[] {
  if (direct !== undefined && rawJson !== undefined) {
    throw new GatewayConfigError('Specify either operatorBindings or operatorBindingsJson, not both')
  }
  let bindings: readonly OperatorBindingRecord[]
  if (direct !== undefined) {
    bindings = direct
  } else if (rawJson !== undefined) {
    const trimmed = rawJson.trim()
    if (trimmed.length === 0) {
      throw new GatewayConfigError('DSH_IM_OPERATOR_BINDINGS is empty or missing')
    }
    let decoded: unknown
    try {
      decoded = JSON.parse(trimmed)
    } catch (error) {
      throw new GatewayConfigError('DSH_IM_OPERATOR_BINDINGS is not valid JSON', { cause: error })
    }
    const parsed = z.array(operatorBindingSchema).safeParse(decoded)
    if (!parsed.success) {
      throw new GatewayConfigError('DSH_IM_OPERATOR_BINDINGS failed schema validation', { cause: parsed.error })
    }
    bindings = parsed.data
  } else {
    throw new GatewayConfigError('Single-daemon gateway requires configured operatorBindings or operatorBindingsJson')
  }
  for (const binding of bindings) {
    if (binding.targetTenantId !== targetTenantId) {
      throw new GatewayConfigError(`Operator binding targets unconfigured tenant ${binding.targetTenantId}`)
    }
  }
  return bindings
}

function resolveValidatedConfig(
  rawConfig: GatewayPluginRawConfig,
  runtimeTenantId: string,
  deps: GatewayPluginDependencies,
): { readonly config: GatewayPluginConfig; readonly bindings: readonly OperatorBindingRecord[] } {
  const parsed = gatewayPluginConfigSchema.safeParse(rawConfig)
  if (!parsed.success) {
    throw new GatewayConfigError(`Invalid single-daemon gateway configuration: ${parsed.error.issues[0]?.message ?? 'schema mismatch'}`, { cause: parsed.error })
  }
  const config = parsed.data
  if (config.targetTenantId !== runtimeTenantId) {
    throw new GatewayConfigError(`Gateway targetTenantId (${config.targetTenantId}) does not match imRuntime tenantId (${runtimeTenantId})`)
  }
  if (!config.channel && !deps.replySender) {
    throw new GatewayConfigError('Single-daemon gateway requires an explicit channel or test reply sender')
  }
  if (config.channel && config.dispatchIntervalMs === 0) {
    throw new GatewayConfigError('Production single-daemon channel requires a positive dispatch interval')
  }
  const bindings = parseConfiguredBindings(config.operatorBindings, config.operatorBindingsJson, config.targetTenantId)
  return { config, bindings }
}

/**
 * Mount the opt-in M1 single-daemon gateway over the co-located `imRuntime` service.
 * Permanent configuration errors exit with `EX_CONFIG` (`78`) when launched via `dsh --profile`.
 *
 * @param ctx - Cordis context providing `storage`, `imRuntime`, and launcher `appExit`/`appReady`.
 * @param rawConfig - Raw single-daemon configuration resolved once at boot.
 * @param deps - Explicit unit-test or keyless qualification dependencies.
 */
export async function apply(
  ctx: Context,
  rawConfig: GatewayPluginRawConfig,
  deps: GatewayPluginDependencies = {},
): Promise<void> {
  const appExit = ctx.get('appExit')
  const appReady = ctx.get('appReady')
  const appShutdown = ctx.get('appShutdown')
  const externalFixture = ctx.get('imGatewayExternalFixture')
  const runtime = ctx.get('imRuntime')
  if (!runtime) throw new GatewayConfigError('Single-daemon gateway requires co-located imRuntime service')

  const rawSystemd = rawConfig.systemd
  const notifier = new SystemdNotifier(
    systemdNotifyConfigSchema.safeParse(rawSystemd ?? {}).success ? rawSystemd : {},
    deps.systemdEnv,
    process.pid,
    deps.systemdTransport,
  )

  let config: GatewayPluginConfig
  let bindings: readonly OperatorBindingRecord[]
  try {
    ({ config, bindings } = resolveValidatedConfig(rawConfig, runtime.config.tenantId, deps))
  } catch (error) {
    const configError = error instanceof GatewayConfigError
      ? error
      : new GatewayConfigError('Single-daemon gateway configuration failed', { cause: error })
    emitFatalDiagnostic('im-gateway', `IM single-daemon configuration error (EX_CONFIG=${EX_CONFIG})`, configError)
    await notifier.notifyStatus(`Configuration error (EX_CONFIG=${EX_CONFIG})`).catch(() => undefined)
    await notifier.close()
    if (appExit && appReady) {
      const cancelConfigExit = appReady.onReady(() => { appExit(EX_CONFIG) })
      ctx.effect(() => () => { cancelConfigExit() }, 'IM single-daemon EX_CONFIG exit')
      return
    }
    throw configError
  }

  if ((config.channel || config.dispatchIntervalMs > 0) && (!appExit || !appReady)) {
    await notifier.close()
    throw new Error('IM single-daemon gateway requires launcher appExit and appReady services')
  }

  if (appShutdown) {
    const cliGraceMs = Math.max(config.shutdownTimeoutMs, runtime.config.shutdownTimeoutMs) + 6_000
    const releaseGrace = appShutdown.registerGrace({ timeoutMs: cliGraceMs, failOnIncomplete: true })
    ctx.effect(() => releaseGrace, 'IM single-daemon aligned CLI shutdown grace')
  }

  const lease = await ImWriterLease.acquire(config.ingressStateDirectory)
  const ledger = new LifecycleLedger(config.ingressStateDirectory, config.lifecycle, deps.lifecycleProbes)
  const startedMs = Date.now()
  let transport: FeishuTransport | DingTalkTransport | undefined
  let feishuChannel: FeishuTransport | undefined
  let detachScheduledSink: (() => void) | undefined
  let ingress: IngressService | undefined
  let interactions: InteractionIngress | undefined
  let publicationBridge: PublicationIngressBridge | undefined
  let headlessCardChannel: DurableHeadlessCardChannel | undefined
  const cardConsumers = new CardConsumers()
  let storage: IngressStorage | undefined
  let operatorSocket: OperatorSocketServer | undefined
  let routeIpcServer: IngressRouteIpcServer | undefined
  let sqlite: SqliteStorageBackend | undefined
  let unregisterBackend: (() => void) | undefined
  let ledgerOpened = false
  let ingressConnected = false
  let ready = false
  let pump: Promise<void> | undefined
  let cancelReady: (() => void) | undefined
  let closing: Promise<void> | undefined
  let closed = false
  let exitCode = 0
  const abort = new AbortController()
  const isShuttingDown = (): boolean => closed || abort.signal.aborted

  const getHealth = (): RedactedHealthSnapshot => {
    const current = ledger.snapshot()
    const activeBindings = storage
      ? storage.listBindings().filter(binding => binding.revokedAt === null).length
      : 0
    return {
      status: closed ? 'stopping' : (ready ? 'ready' : 'starting'),
      ready: ready && !closed,
      pid: current.currentBoot.pid,
      bootId: current.currentBoot.bootId,
      startedAt: current.currentBoot.startedAt,
      uptimeMs: Math.max(0, Date.now() - startedMs),
      deploymentMode: 'single-daemon',
      credentialBoundary: 'co-located-process',
      watchdogEnabled: notifier.watchdogIntervalMs !== null,
      watchdogIntervalMs: notifier.watchdogIntervalMs,
      uncleanExitDetected: current.uncleanExitDetected,
      uncleanExitCount: current.uncleanExitCount,
      ingressConnected,
      runtimeReady: !closed,
      activeBindings,
      resources: current.currentBoot.resources,
    }
  }

  const cleanup = (): Promise<void> => {
    if (closing) return closing
    closed = true
    ready = false
    abort.abort()
    closing = releaseAfterQuiescence(async () => {
      const registrationErrors: unknown[] = []
      try { cancelReady?.() } catch (error) { registrationErrors.push(error) }
      await notifier.notifyStopping('Draining single-daemon gateway').catch(() => undefined)
      if (ledgerOpened) {
        try { await ledger.markStopping() } catch (error) { registrationErrors.push(error) }
      }
      const work: Promise<unknown>[] = []
      detachScheduledSink?.()
      detachScheduledSink = undefined
      if (transport) work.push(transport.close().finally(() => { ingressConnected = false }))
      if (routeIpcServer) work.push(routeIpcServer.close())
      if (headlessCardChannel) work.push(headlessCardChannel.close())
      if (interactions) work.push(interactions.close())
      if (publicationBridge) work.push(publicationBridge.close())
      if (ingress) work.push(ingress.close())
      if (pump) work.push(pump)
      // Coordinate active tenant turn drain before persisting cleanShutdown=true in the ledger.
      let runtimeDrainError: unknown
      const runtimeDrain = runtime.handleClientDisconnected().catch((error: unknown) => {
        runtimeDrainError = error
      })
      work.push(runtimeDrain)
      if (operatorSocket) work.push(operatorSocket.close())
      work.push(notifier.close())
      const settled = await Promise.allSettled(work)
      const errors: unknown[] = [...registrationErrors]
      for (const result of settled) if (result.status === 'rejected') errors.push(result.reason)
      if (runtimeDrainError !== undefined) {
        if (errors.length === 0 && isOnlyBenignSessionFlush(runtimeDrainError)) {
          try { await runtime.settleProvenClosedReceipts() } catch (settleError) { errors.push(settleError) }
        }
        const benign = errors.length === 0 && isOnlyBenignSessionFlush(runtimeDrainError) && !runtime.hasOpenReceipt()
        if (benign) ctx.logger.warn('IM single-daemon shutdown settled after a detached session flush', runtimeDrainError)
        else errors.push(runtimeDrainError)
      }
      if (errors.length === 1) {
        const primary = errors[0]
        appShutdown?.reportFailure(primary)
        emitFatalDiagnostic('im-gateway', 'IM single-daemon work did not drain', primary)
        throw primary instanceof Error ? primary : new Error('IM single-daemon work did not drain', { cause: primary })
      }
      if (errors.length > 1) {
        const aggregate = new AggregateError(errors, 'IM single-daemon work did not drain')
        appShutdown?.reportFailure(aggregate)
        emitFatalDiagnostic('im-gateway', 'IM single-daemon work did not drain', aggregate)
        throw aggregate
      }
    }, async () => {
      const errors: unknown[] = []
      if (sqlite) {
        try { await sqlite.close() } catch (error) { errors.push(error) }
      }
      if (errors.length === 0 && unregisterBackend) {
        try { unregisterBackend() } catch (error) { errors.push(error) }
      }
      if (ledgerOpened) {
        try { await ledger.markStopped(exitCode) } catch (error) { errors.push(error) }
      }
      try { await ledger.close() } catch (error) { errors.push(error) }
      if (errors.length === 0) {
        try { await lease.release() } catch (error) { errors.push(error) }
      }
      if (errors.length === 1) {
        const primary = errors[0]
        appShutdown?.reportFailure(primary)
        throw primary instanceof Error ? primary : new Error('IM single-daemon storage cleanup failed', { cause: primary })
      }
      if (errors.length > 1) {
        const aggregate = new AggregateError(errors, 'IM single-daemon storage cleanup failed')
        appShutdown?.reportFailure(aggregate)
        throw aggregate
      }
    }, config.shutdownTimeoutMs, 'IM single-daemon shutdown deadline exceeded', (error) => {
      appShutdown?.reportFailure(error)
      ctx.logger.error('IM single-daemon shutdown continued after the deadline', error)
      emitFatalDiagnostic('im-gateway', 'IM single-daemon shutdown continued after the deadline', error)
    })
    return closing
  }
  ctx.effect(() => cleanup, 'IM single-daemon ownership')

  try {
    await ledger.open()
    ledgerOpened = true
    const openedStorage = await openIngressStorage(
      ctx,
      config.ingressStateDirectory,
      `sqlite:im-gateway:${config.gatewayId}`,
      bindings,
    )
    sqlite = openedStorage.sqlite
    unregisterBackend = openedStorage.unregisterBackend
    const facility = openedStorage.facility
    storage = openedStorage.storage
    const deploymentRouteStore = new IngressDeploymentRouteStore(
      await facility.open(ingressDeploymentRouteDomainSpec),
      Date.now,
      { sqlitePath: join(config.ingressStateDirectory, 'ingress.sqlite') },
    )
    const cloudDeployment = runtime.getCloudDeploymentStore()
    const cloudCoordinated = config.routeIpcSocketPath !== undefined || cloudDeployment !== undefined
    if (cloudCoordinated) {
      await deploymentRouteStore.ensureTenantSeed({
        tenantId: config.targetTenantId,
        revisionId: 'rev-0',
        ingressEnabled: bindings.length > 0 || (config.channel?.kind === 'feishu' && config.channel.projectGroup !== undefined),
      })
      if (config.routeIpcSocketPath !== undefined) {
        const socketPolicy = config.routeIpcSocketMode !== undefined || config.routeIpcTrustedClientGid !== undefined
          ? {
            ...(config.routeIpcSocketMode !== undefined ? { socketMode: config.routeIpcSocketMode } : {}),
            ...(config.routeIpcTrustedClientGid !== undefined ? { expectedClientGid: config.routeIpcTrustedClientGid } : {}),
          }
          : undefined
        routeIpcServer = new IngressRouteIpcServer(
          config.routeIpcSocketPath,
          config.targetTenantId,
          deploymentRouteStore,
          undefined,
          socketPolicy,
        )
        await routeIpcServer.listen()
      } else if (cloudDeployment !== undefined) {
        cloudDeployment.setIngressCoordinator(deploymentRouteStore)
      }
    }
    const botOpenId = config.channel?.kind === 'feishu'
      ? (config.channel.botOpenId ?? config.channel.projectGroup?.botOpenId)
      : undefined

    const runtimeHandler: Pick<TenantRuntimeIpcHandler, 'handleListInteractions' | 'handleAnswerInteraction'> = {
      handleListInteractions: (req) => {
        const active = ctx.get('imRuntimeHandler')
        if (!active?.handleListInteractions) {
          return Promise.resolve({
            id: randomUUID(),
            type: 'list_interactions_ack',
            deliveryKey: req.deliveryKey,
            approvals: [],
            questions: [],
          })
        }
        return active.handleListInteractions(req)
      },
      handleAnswerInteraction: (req) => {
        const active = ctx.get('imRuntimeHandler')
        if (!active?.handleAnswerInteraction) {
          return Promise.resolve({
            id: randomUUID(),
            type: 'answer_interaction_ack',
            accepted: false,
          })
        }
        return active.handleAnswerInteraction(req)
      },
    }
    const inProcessClient = createInProcessTenantClient(runtime, runtimeHandler)
    const provider: TenantIpcClientProvider = {
      getClient(targetTenantId: TargetTenantId): Promise<TenantDeliveryClient> {
        if (closed) return Promise.reject(new Error('IM single-daemon gateway is closed'))
        if (targetTenantId !== config.targetTenantId) {
          return Promise.reject(new Error(`Unconfigured tenant ${targetTenantId}`))
        }
        return Promise.resolve(inProcessClient)
      },
    }

    const acceptor: IngressDurableAcceptor = {
      handleIncomingMessage(message) {
        if (!ingress || closed) return Promise.reject(new Error('IM single-daemon gateway is not accepting messages'))
        return ingress.handleIncomingMessage(message)
      },
    }

    const feishuDeps = deps.feishu ?? externalFixture?.feishu
    const dingtalkDeps = deps.dingtalk ?? externalFixture?.dingtalk
    const onIngressReady = deps.onIngressReady ?? externalFixture?.onIngressReady

    let firstDmPairingCardHandler: ((action: NormalizedFeishuCardAction) => Promise<CardCallbackResult>) | undefined
    const builtTransport = buildPlatformTransport({
      channel: config.channel,
      acceptor,
      replySender: deps.replySender,
      feishuDeps,
      dingtalkDeps,
      requireSoleAppBot: false,
      resolveGroupRoute: message => ingress?.resolveGroupRouteForMessage(message),
      allowGroupBindingChallenges: Boolean(botOpenId && cloudCoordinated),
      handleFeishuCardAction: (action, rawEvent) => {
        if (closed) return Promise.reject(new Error('IM single-daemon gateway is not accepting card callbacks'))
        if (isPublicationApprovalCardAction(action.actionValue)) {
          if (!publicationBridge) {
            return Promise.resolve({ success: false, toast: 'Publication approval is disabled.' })
          }
          return publicationBridge.handleRawCardAction(rawEvent)
        }
        if (action.actionValue.kind === 'access_request') {
          if (!firstDmPairingCardHandler) {
            return Promise.resolve({ success: false, toast: '当前部署未启用私聊访问审批。' })
          }
          return firstDmPairingCardHandler(action)
        }
        return routeSharedFeishuCardAction(action, { interactions, headlessCardChannel })
      },
    })
    transport = builtTransport.transport
    feishuChannel = builtTransport.feishuChannel
    const configuredFeishuAppId = config.channel?.kind === 'feishu' ? config.channel.appId : null
    deploymentRouteStore.setFeishuListenerHooks({
      configuredAppId: configuredFeishuAppId,
      getListenerState: () => (feishuChannel ? feishuChannel.getListenerState() : 'not_configured'),
      suspendFeishuApp: async (appId) => {
        if (configuredFeishuAppId !== appId || !feishuChannel) return
        await feishuChannel.suspendListener()
        ingressConnected = false
      },
      resumeFeishuApp: async (appId) => {
        if (configuredFeishuAppId !== appId || !feishuChannel) return
        if (feishuChannel.getListenerState() === 'stopped') {
          await feishuChannel.resumeListener()
          ingressConnected = true
        }
      },
    })
    if (cloudDeployment !== undefined && config.routeIpcSocketPath === undefined) {
      await cloudDeployment.reconcilePendingActivation()
    }
    const sender = builtTransport.sender
    if (!sender) throw new GatewayConfigError('No configured platform reply sender')
    const { projectGroup, audienceLookup, privateDmVerifier } = builtTransport
    const boundFeishu = feishuChannel

    const pairingService = runtime.getSelfServicePairing()
    const onPairingApprovalStep = deps.onPairingApprovalStep ?? externalFixture?.onPairingApprovalStep
    let pairingDeps: FirstDmPairingGatewayDeps | undefined
    let firstDmPairingIntake: FirstDmPairingIntake | undefined
    if (pairingService && boundFeishu && config.channel?.kind === 'feishu') {
      const boundStorage = storage
      const namespace = pairingService.expectedNamespace()
      const boundPairingDeps: FirstDmPairingGatewayDeps = {
        verifyPrivateDmChat: params => boundFeishu.verifyPrivateDmChat(params),
        hasObservedGroupChat: chatId => boundStorage.hasObservedGroupChat(
          namespace.provider, namespace.appId, namespace.tenantId, chatId,
        ),
        hasRevokedOperatorBinding: (candidates) => {
          const allBindings = boundStorage.listBindings()
          return candidates.some(candidate => allBindings.some(row => (
            row.revokedAt !== null
            && row.provider === candidate.provider
            && row.appId === candidate.appId
            && row.tenantId === candidate.tenantId
            && row.senderId === candidate.value
            && (row.senderFamily === undefined || row.senderFamily === candidate.family)
          )))
        },
        hasActiveOperatorBinding: (candidates, chatId) => {
          const allBindings = boundStorage.listBindings()
          return candidates.some(candidate => allBindings.some(row => (
            row.revokedAt === null
            && row.provider === candidate.provider
            && row.appId === candidate.appId
            && row.tenantId === candidate.tenantId
            && row.chatId === chatId
            && row.senderId === candidate.value
            && (row.senderFamily === undefined || row.senderFamily === candidate.family)
          )))
        },
        persistOperatorBinding: async (binding) => {
          if (!ingress) throw new Error('Ingress service is not initialized')
          const bindingKey = encodeOperatorBindingKey(
            binding.provider, binding.appId, binding.tenantId, binding.chatId, binding.senderId,
          )
          return ingress.activatePairedBinding({
            bindingKey,
            operatorId: binding.operatorId,
            targetTenantId: binding.targetTenantId,
            provider: binding.provider,
            appId: binding.appId,
            tenantId: binding.tenantId,
            chatId: binding.chatId,
            senderId: binding.senderId,
            senderFamily: binding.senderFamily,
            verifiedChatType: binding.verifiedChatType,
            ...(binding.claimId !== undefined ? { enrollmentClaimId: binding.claimId } : {}),
            authorizedAt: new Date().toISOString(),
            revokedAt: null,
          })
        },
        rollbackOperatorBinding: async (binding) => {
          if (!ingress) return
          const bindingKey = encodeOperatorBindingKey(
            binding.provider, binding.appId, binding.tenantId, binding.chatId, binding.senderId,
          )
          await ingress.rollbackPairedBinding(bindingKey, binding.claimId)
        },
        sendDirectText: async (chatId, text) => {
          const sent = await boundFeishu.sendTextMessage({ chatId, text })
          return { messageId: sent.messageId }
        },
        sendDirectCard: async (chatId, card) => {
          const sent = await boundFeishu.sendInteractiveCard(chatId, card)
          return { messageId: sent.messageId }
        },
        ...(onPairingApprovalStep !== undefined ? { onApprovalStepPersisted: onPairingApprovalStep } : {}),
      }
      pairingDeps = boundPairingDeps
      firstDmPairingCardHandler = action => pairingService.handleCardAction(action, boundPairingDeps)
      firstDmPairingIntake = {
        handleUnboundPrivateDm: event => pairingService.handleUnboundPrivateDm(event, boundPairingDeps),
        handleBoundPrivateDm: event => pairingService.handleBoundPrivateDm(event, boundPairingDeps),
        onOperatorBindingRevoked: async (binding) => {
          const groupDm = runtime.getGroupDmRouter()
          if (!groupDm || binding.provider !== 'feishu') return
          await groupDm.revokeBinding({
            provider: 'feishu',
            appId: binding.appId,
            tenantId: binding.tenantId,
            family: binding.senderFamily ?? 'open_id',
            value: binding.senderId,
          })
        },
      }
    }

    if (cloudCoordinated && boundFeishu && config.channel?.kind === 'feishu') {
      const channelAppId = config.channel.appId
      const isCloudGroupChat = (appId: string, chatId: string): boolean => (
        (projectGroup?.appId === appId && projectGroup.chatId === chatId)
        || deploymentRouteStore.hasBoundGroupChat(appId, chatId)
      )
      const boundStorage = storage
      publicationBridge = new PublicationIngressBridge({
        config: {
          targetTenantId: config.targetTenantId,
          expectedAppId: channelAppId,
          expectedTenantId: '__dynamic__',
          memberIdType: 'open_id',
          locale: 'zh',
          maxPendingCallbacks: 32,
          maxPromptsPerPoll: 8,
        },
        storage: boundStorage,
        getClient: (targetTenantId) => {
          if (closed) return Promise.reject(new Error('IM single-daemon gateway is closed'))
          if (targetTenantId !== config.targetTenantId) {
            return Promise.reject(new Error(`Unconfigured tenant ${targetTenantId}`))
          }
          return Promise.resolve(inProcessClient)
        },
        listChatMembers: request => boundFeishu.listChatMembers({ ...request, requireSoleAppBot: true }),
        sendInteractiveCard: (chatId, card, options) => boundFeishu.sendInteractiveCard(chatId, card, options),
        sendTextMessage: request => boundFeishu.sendTextMessage(request),
        resolveExpectedTenantId: (targetTenantId) => {
          const fromRoute = deploymentRouteStore.getTenantState(targetTenantId)?.activeGroupRoute?.feishuTenantId
          if (fromRoute !== undefined) return fromRoute
          const binding = boundStorage.listBindings().find(row => (
            row.provider === 'feishu'
            && row.revokedAt === null
            && row.verifiedChatType !== 'group'
            && row.targetTenantId === targetTenantId
            && row.appId === channelAppId
            && !isCloudGroupChat(row.appId, row.chatId)
            && !boundStorage.hasObservedGroupChat(row.provider, row.appId, row.tenantId, row.chatId)
          ))
          return binding?.tenantId
        },
        isGroupChat: isCloudGroupChat,
      })
    }

    ingress = new IngressService({
      maxStoredDeliveries: config.maxStoredDeliveries,
      maxPendingAdmissions: config.maxPendingAdmissions,
      maxPromptBytes: config.maxPromptBytes,
      maxReplyBytes: config.maxReplyBytes,
      maxEventAgeMs: config.maxEventAgeMs,
      maxFutureSkewMs: config.maxFutureSkewMs,
      maxOutboxAttempts: config.maxOutboxAttempts,
    }, storage, provider, sender, projectGroup, audienceLookup, publicationBridge, privateDmVerifier, firstDmPairingIntake)
    const defaultOperatorId = runtime.config.operatorIds[0]
    ingress.attachDeploymentRouteStore(
      deploymentRouteStore,
      defaultOperatorId !== undefined ? { [config.targetTenantId]: defaultOperatorId } : undefined,
    )
    if (config.channel?.kind === 'feishu' && cloudCoordinated) {
      ingress.attachGroupBindingChallengeIntake({
        handleGroupBindingChallenge: async (event) => {
          if (!botOpenId) return { handled: false }
          if (extractGroupChallengeCode(event.text) === undefined) return { handled: false }
          const botMentioned = classifyGroupMention(event.mentions ?? [], botOpenId) === 'bound-bot'
          const result = await inProcessClient.consumeGroupBindingChallenge?.({
            appId: event.appId,
            tenantId: event.tenantId,
            chatId: event.chatId,
            chatType: event.chatType,
            sender: {
              provider: 'feishu',
              appId: event.appId,
              tenantId: event.tenantId,
              family: event.senderFamily ?? 'open_id',
              value: event.senderId,
            },
            ...(event.senderIds !== undefined ? { senderIds: event.senderIds } : {}),
            botMentioned,
            text: event.text,
            eventId: event.eventId,
          })
          if (result?.matched && result.challengeId !== undefined) {
            return { handled: true, requestId: `group-bind:${result.challengeId}`, duplicate: false }
          }
          return { handled: false }
        },
      })
    }

    if (config.interactions) {
      if (!feishuChannel) throw new GatewayConfigError('Interactive card publisher requires Feishu channel')
      const publisher = feishuChannel
      interactions = new InteractionIngress(
        await facility.open(publishedInteractionDomain),
        config.interactions,
        storage,
        ingress,
        (targetTenantId) => {
          if (closed) return Promise.reject(new Error('IM single-daemon gateway is closed'))
          if (targetTenantId !== config.targetTenantId) return Promise.reject(new Error(`Unconfigured tenant ${targetTenantId}`))
          return Promise.resolve(inProcessClient)
        },
        (chatId, card) => publisher.sendInteractiveCard(chatId, card),
      )
    }

    headlessCardChannel = registerSharedCardChannel({
      ctx,
      channel: config.channel,
      feishuChannel,
      allowedTargetTenantIds: new Set([config.targetTenantId]),
      workspace: config.cardChannelWorkspace ?? config.ingressStateDirectory,
      maxCardBytes: config.interactions?.maxCardBytes ?? 32768,
      explicitBindingKey: config.cardChannelBindingKey,
      storage,
      ingress,
      cardConsumers,
      isClosed: () => closed,
    })

    if (config.operatorSocket) {
      const boundStorage = storage
      operatorSocket = new OperatorSocketServer(config.operatorSocket, {
        getHealth,
        getLedger: () => ledger.snapshot(),
        getOutbox: maxEntries => formatRedactedOutbox(boundStorage.listDeliveries(), maxEntries),
      })
      await operatorSocket.listen()
    }

    const handle: ImGatewayHandle = {
      ingress,
      ledger,
      notifier,
      operatorSocket,
      getHealth,
    }
    ctx.provide('imIngress', ingress)
    ctx.provide('imGateway', handle)

    if (pairingService && pairingDeps) {
      const reconciled = await pairingService.reconcileApprovingRequests(pairingDeps)
      if (
        reconciled.reconciledApproved.length > 0
        || reconciled.failedClosed.length > 0
        || reconciled.deferred.length > 0
        || reconciled.expiredScopeMismatch.length > 0
      ) {
        ctx.logger.info(
          `IM self-service pairing startup reconciliation: approved=${reconciled.reconciledApproved.length}, `
          + `failedClosed=${reconciled.failedClosed.length}, deferred=${reconciled.deferred.length}, `
          + `expiredScopeMismatch=${reconciled.expiredScopeMismatch.length}`,
        )
      }
    }

    if (transport) {
      if (configuredFeishuAppId !== null && feishuChannel && deploymentRouteStore.isFeishuAppReleased(configuredFeishuAppId)) {
        feishuChannel.suspendWithoutStarting()
        ingressConnected = false
      } else {
        await transport.start()
        ingressConnected = true
      }
    } else {
      ingressConnected = true
    }
    if (boundFeishu) {
      detachScheduledSink = runtime.attachScheduledOutboundSink({
        verifyPrivateDmChat: params => boundFeishu.verifyPrivateDmChat(params),
        sendPrivateDm: async (request) => {
          const sent = await boundFeishu.sendTextMessage({ chatId: request.chatId, text: request.text })
          return { messageId: sent.messageId }
        },
      })
    }

    const service = ingress
    const activateReady = (): void => {
      if (closed) return
      ready = true
      void ledger.markReady().catch((error: unknown) => {
        if (!isShuttingDown()) ctx.logger.warn('IM single-daemon ready ledger update failed', error)
      })
      ledger.startHeartbeat((error) => {
        if (!isShuttingDown()) ctx.logger.warn('IM single-daemon heartbeat write failed', error)
      })
      void notifier.notifyReady(`single-daemon ready (tenant=${config.targetTenantId})`).catch((error: unknown) => {
        if (!isShuttingDown()) ctx.logger.warn('IM single-daemon sd_notify READY=1 failed', error)
      })
      notifier.startWatchdog((error) => {
        if (!isShuttingDown()) ctx.logger.warn('IM single-daemon sd_notify WATCHDOG=1 failed', error)
      })
      onIngressReady?.(handle)
    }

    if (config.dispatchIntervalMs > 0 && appReady && appExit) {
      cancelReady = appReady.onReady(() => {
        if (closed || pump) return
        activateReady()
        pump = runIngressDispatchLoop({
          signal: abort.signal,
          isShuttingDown,
          dispatchIntervalMs: config.dispatchIntervalMs,
          audienceRefreshIntervalMs: config.audienceRefreshIntervalMs,
          hasProjectGroup: () => service.hasActiveGroupRoute(),
          runPass: runIngressDispatchPass,
          dispatchPending: () => service.dispatchPending(),
          pollPending: () => {
            const activeInteractions = interactions
            const activePub = publicationBridge
            return activeInteractions === undefined && activePub === undefined
              ? undefined
              : async () => {
                await activeInteractions?.pollPending()
                await activePub?.pollPending()
              }
          },
          syncGroupAudience: () => service.syncGroupAudience(),
          logLabel: 'IM single-daemon',
          warn: (message, error) => {
            if (error !== undefined) ctx.logger.warn(message, error)
            else ctx.logger.warn(message)
          },
        })
        void pump.catch((error: unknown) => {
          if (closed) return
          exitCode = 1
          ctx.logger.error('IM single-daemon dispatch failed', error)
          emitFatalDiagnostic('im-gateway', 'IM single-daemon dispatch failed', error)
          appExit(1)
        })
      })
    } else {
      activateReady()
    }
  } catch (error) {
    exitCode = error instanceof GatewayConfigError ? EX_CONFIG : 1
    emitFatalDiagnostic('im-gateway', 'IM single-daemon startup failed', error)
    try { await cleanup() } catch (cleanupError) {
      if (appExit && appReady) {
        const cancelFailExit = appReady.onReady(() => { appExit(exitCode) })
        ctx.effect(() => () => { cancelFailExit() }, 'IM single-daemon startup failure exit')
      }
      throw new AggregateError([error, cleanupError], 'IM single-daemon startup failed')
    }
    if (appExit && appReady) {
      const cancelFailExit = appReady.onReady(() => { appExit(exitCode) })
      ctx.effect(() => () => { cancelFailExit() }, 'IM single-daemon startup failure exit')
      return
    }
    throw error
  }
}
