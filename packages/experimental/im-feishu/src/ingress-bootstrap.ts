/**
 * Shared ingress bootstrap helpers consolidated from `ingress-plugin.ts` (two-process M0 ingress)
 * and `gateway-plugin.ts` (co-located M1 single-daemon gateway).
 *
 * Consolidates demonstrably identical setup:
 * - WAL SQLite `ingress.sqlite` domain opening and operator binding reconciliation
 * - Feishu / DingTalk platform transport, reply sender, group-audience lookup, and private-DM verifier construction
 * - Shared headless `DurableHeadlessCardChannel` + `cardChannel` Cordis registration
 * - Bounded dispatch + periodic group-audience refresh loop
 *
 * Intentionally left separate in each plugin:
 * - Process lifecycle & credential boundaries (tool-free multi-tenant Unix-socket IPC with OS UID/GID peer checks,
 *   Stage 3 publication bridge, and owner-notice handoff in `ingress-plugin.ts` vs. co-located `imRuntime` drain,
 *   `EX_CONFIG` exit mapping, `SystemdNotifier`, `LifecycleLedger`, `OperatorSocketServer`, first-DM pairing, and
 *   scheduled outbound sink in `gateway-plugin.ts`).
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu/ingress-bootstrap
 */

import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { Context } from '@deepseek-ai/cordis'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { SqliteStorageBackend } from '@deepseek-ai/dsh-storage-sqlite'
import { DingTalkTransport, type DingTalkTransportDependencies } from '@deepseek-ai/dsh-experimental-im-dingtalk'
import { CardConsumers, type CardCallbackResult, type CardChannelService, type NormalizedFeishuCardAction } from './card-channel.ts'
import { formatRedactedDiagnosticError } from './fatal-diagnostics.ts'
import { FeishuTransport, type FeishuTransportDependencies } from './feishu-transport.ts'
import { DurableHeadlessCardChannel } from './headless-card-channel.ts'
import type { GroupAudienceLookup, ImReplySender, IngressService, PrivateDmVerifier } from './ingress.ts'
import type { RegisteredGroupRoute } from './group-mention.ts'
import { isRecoverableWriterBusy } from './ipc.ts'
import { DingTalkReplySender, FeishuReplySender } from './reply-senders.ts'
import { IngressStorage, ingressDomainSpec, type OperatorBindingRecord } from './storage.ts'
import type { IncomingImMessage, IngressDurableAcceptor } from './types.ts'
import type { ImChannelConfig } from './ingress-plugin.ts'

/** Opened ingress SQLite backend, Cordis registration disposer, domain facility, and reconciled storage. */
export interface OpenedIngressStorage {
  readonly sqlite: SqliteStorageBackend
  readonly unregisterBackend: () => void
  readonly facility: DomainFacility
  readonly storage: IngressStorage
}

/**
 * Open `ingress.sqlite` in WAL mode, register it under `backendKey`, open the `im_ingress`
 * domain, and reconcile configured operator bindings.
 *
 * @param ctx - Cordis context owning `storage`.
 * @param stateDirectory - Directory containing `ingress.sqlite`.
 * @param backendKey - Unique backend registration key for this plugin lifetime.
 * @param bindings - Configured operator bindings to reconcile on startup.
 * @returns Opened SQLite backend, registration disposer, domain facility, and `IngressStorage`.
 */
export async function openIngressStorage(
  ctx: Context,
  stateDirectory: string,
  backendKey: string,
  bindings: readonly OperatorBindingRecord[],
): Promise<OpenedIngressStorage> {
  const sqlite = new SqliteStorageBackend({ path: join(stateDirectory, 'ingress.sqlite'), journalMode: 'wal' })
  const unregisterBackend = ctx.storage.backend.register(backendKey, sqlite)
  try {
    const facility = new DomainFacility(ctx, { backend: backendKey, routes: {} })
    const storage = new IngressStorage(await facility.open(ingressDomainSpec))
    await storage.reconcileConfiguredBindings(bindings)
    return { sqlite, unregisterBackend, facility, storage }
  } catch (error) {
    try { await sqlite.close() } catch { /* preserve startup error */ }
    try { unregisterBackend() } catch { /* preserve startup error */ }
    throw error
  }
}

/** Constructed platform transport, optional Feishu channel reference, sender, and lookup helpers. */
export interface BuiltPlatformTransport {
  readonly transport: FeishuTransport | DingTalkTransport | undefined
  readonly feishuChannel: FeishuTransport | undefined
  readonly sender: ImReplySender | undefined
  readonly projectGroup: Extract<ImChannelConfig, { readonly kind: 'feishu' }>['projectGroup']
  readonly audienceLookup: GroupAudienceLookup | undefined
  readonly privateDmVerifier: PrivateDmVerifier | undefined
}

/**
 * Construct the configured Feishu or DingTalk transport, default platform reply sender,
 * optional project-group membership lookup, and private-DM verifier.
 *
 * @param options - Validated channel config, durable message acceptor, card-action handler, and transport overrides.
 * @returns Constructed transport components; caller verifies `sender` is defined.
 */
export function buildPlatformTransport(options: {
  readonly channel: ImChannelConfig | undefined
  readonly acceptor: IngressDurableAcceptor
  readonly replySender?: ImReplySender | undefined
  readonly feishuDeps?: FeishuTransportDependencies | undefined
  readonly dingtalkDeps?: DingTalkTransportDependencies | undefined
  readonly handleFeishuCardAction: (action: NormalizedFeishuCardAction, rawEvent?: unknown) => Promise<CardCallbackResult>
  readonly requireSoleAppBot: boolean
  readonly resolveGroupRoute?: ((message: IncomingImMessage) => RegisteredGroupRoute | undefined) | undefined
  readonly allowGroupBindingChallenges?: boolean | undefined
}): BuiltPlatformTransport {
  let transport: FeishuTransport | DingTalkTransport | undefined
  let feishuChannel: FeishuTransport | undefined
  let sender = options.replySender

  if (options.channel?.kind === 'feishu') {
    const { kind: _kind, ...settings } = options.channel
    const mergedFeishuDeps: FeishuTransportDependencies = {
      ...options.feishuDeps,
      ...(options.resolveGroupRoute !== undefined ? { resolveGroupRoute: options.resolveGroupRoute } : {}),
      ...(options.allowGroupBindingChallenges !== undefined
        ? { allowGroupBindingChallenges: options.allowGroupBindingChallenges }
        : {}),
    }
    const channel = new FeishuTransport(
      settings,
      options.acceptor,
      { handleCardAction: options.handleFeishuCardAction },
      mergedFeishuDeps,
    )
    feishuChannel = channel
    transport = channel
    sender ??= new FeishuReplySender(channel)
  } else if (options.channel?.kind === 'dingtalk') {
    const { kind: _kind, ...settings } = options.channel
    const channel = new DingTalkTransport(settings, options.acceptor, options.dingtalkDeps)
    transport = channel
    sender ??= new DingTalkReplySender(channel)
  }

  const projectGroup = options.channel?.kind === 'feishu' ? options.channel.projectGroup : undefined
  const boundFeishu = feishuChannel
  const audienceLookup: GroupAudienceLookup | undefined = boundFeishu ? {
    fetchGroupMembers: route => boundFeishu.listChatMembers({
      chatId: route.chatId,
      memberIdType: route.memberIdType ?? 'open_id',
      tenantId: route.tenantId,
      requireSoleAppBot: options.requireSoleAppBot,
    }),
  } : undefined

  const privateDmVerifier: PrivateDmVerifier | undefined = boundFeishu ? {
    verifyPrivateDmChat: params => boundFeishu.verifyPrivateDmChat(params),
  } : undefined

  return {
    transport,
    feishuChannel,
    sender,
    projectGroup,
    audienceLookup,
    privateDmVerifier,
  }
}

/**
 * Route standard Feishu interactive card callbacks shared by both ingress and single-daemon gateway
 * (`approval`/`question_*` -> `InteractionIngress`, otherwise `DurableHeadlessCardChannel`).
 * Plugin-specific card kinds (such as `publication` or `access_request`) are handled by the caller first.
 *
 * @param action - Normalized Feishu card action payload.
 * @param delegates - Live `interactions` and `headlessCardChannel` handlers when enabled.
 * @returns Card callback toast result.
 */
export function routeSharedFeishuCardAction(
  action: NormalizedFeishuCardAction,
  delegates: {
    readonly interactions?: { handleCardAction(action: NormalizedFeishuCardAction): Promise<CardCallbackResult> } | undefined
    readonly headlessCardChannel?: { handleCardAction(action: NormalizedFeishuCardAction): Promise<CardCallbackResult> } | undefined
  },
): Promise<CardCallbackResult> {
  const kind = action.actionValue.kind
  const isInteractionAction = kind === 'approval' || action.actionName?.startsWith('question_') === true
  if (isInteractionAction) {
    if (!delegates.interactions) {
      return Promise.resolve({ success: false, toast: 'Tool approvals are disabled in this deployment.' })
    }
    return delegates.interactions.handleCardAction(action)
  }
  if (delegates.headlessCardChannel) return delegates.headlessCardChannel.handleCardAction(action)
  return Promise.resolve({ success: false, toast: '此卡片操作不可用。' })
}

/**
 * Mount the shared `DurableHeadlessCardChannel` (when Feishu is active) and provide the
 * `cardChannel` Cordis service.
 *
 * @param options - Cordis context, Feishu channel, storage, ingress, tenant allowlist, and closed predicate.
 * @returns Constructed headless card channel (or undefined when Feishu is not configured).
 */
export function registerSharedCardChannel(options: {
  readonly ctx: Context
  readonly channel: ImChannelConfig | undefined
  readonly feishuChannel: FeishuTransport | undefined
  readonly allowedTargetTenantIds: ReadonlySet<string>
  readonly workspace: string
  readonly maxCardBytes: number
  readonly explicitBindingKey: string | undefined
  readonly storage: IngressStorage
  readonly ingress: IngressService
  readonly cardConsumers: CardConsumers
  readonly isClosed: () => boolean
}): DurableHeadlessCardChannel | undefined {
  let headlessCardChannel: DurableHeadlessCardChannel | undefined
  if (options.feishuChannel && options.channel?.kind === 'feishu') {
    const publisher = options.feishuChannel
    headlessCardChannel = new DurableHeadlessCardChannel({
      appId: options.channel.appId,
      allowedTargetTenantIds: new Set(options.allowedTargetTenantIds),
      workspace: options.workspace,
      maxCardBytes: options.maxCardBytes,
      explicitBindingKey: options.explicitBindingKey,
      storage: options.storage,
      ingress: options.ingress,
      consumers: options.cardConsumers,
      sendCard: (chatId, card) => publisher.sendInteractiveCard(chatId, card),
    })
  }
  const sharedCardChannel: CardChannelService = {
    cardChannel: () => (options.isClosed() ? undefined : headlessCardChannel?.cardChannel()),
    registerCardConsumer: (kind, consumer) => options.cardConsumers.register(kind, consumer),
  }
  options.ctx.provide('cardChannel', sharedCardChannel)
  return headlessCardChannel
}

/**
 * Run the bounded periodic ingress dispatch and optional group-audience refresh loop until aborted.
 *
 * @param options - Dispatch pass runner, poll callback, intervals, shutdown signal, and logger labels.
 * @returns Promise resolving cleanly when `signal` aborts.
 */
export async function runIngressDispatchLoop(options: {
  readonly signal: AbortSignal
  readonly isShuttingDown: () => boolean
  readonly dispatchIntervalMs: number
  readonly audienceRefreshIntervalMs: number
  readonly hasProjectGroup: boolean | (() => boolean)
  readonly runPass: (
    dispatch: () => Promise<void>,
    poll: (() => Promise<void>) | undefined,
    onDefer?: (error: unknown) => void,
  ) => Promise<boolean>
  readonly dispatchPending: () => Promise<void>
  readonly pollPending: () => (() => Promise<void>) | undefined
  readonly syncGroupAudience: () => Promise<void>
  readonly logLabel: string
  readonly warn: (message: string, error?: unknown) => void
}): Promise<void> {
  let lastAudienceSync = 0
  while (!options.signal.aborted) {
    let deferralReason: string | undefined
    let deferred = false
    try {
      deferred = await options.runPass(
        options.dispatchPending,
        options.pollPending(),
        (error) => { deferralReason ??= formatRedactedDiagnosticError(error) },
      )
    } catch (error) {
      if (options.isShuttingDown()) break
      throw error
    }
    if (deferred) options.warn(`${options.logLabel} deferred dispatch: ${deferralReason ?? 'tenant busy'}`)
    const groupActive = typeof options.hasProjectGroup === 'function'
      ? options.hasProjectGroup()
      : options.hasProjectGroup
    if (groupActive && !options.isShuttingDown() && Date.now() - lastAudienceSync >= options.audienceRefreshIntervalMs) {
      lastAudienceSync = Date.now()
      try {
        await options.syncGroupAudience()
      } catch (error) {
        if (!options.isShuttingDown() && !isRecoverableWriterBusy(error)) {
          options.warn(`${options.logLabel} group audience refresh failed`, error)
        }
      }
    }
    try { await delay(options.dispatchIntervalMs, undefined, { signal: options.signal }) }
    catch (error) { if (!(error instanceof Error && error.name === 'AbortError')) throw error }
  }
}
