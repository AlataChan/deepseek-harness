/**
 * Resident public web capability readiness inspection and provider-dispatch authorization adapter.
 *
 * Inspects local tool registration and provider readiness without network I/O, reads optional
 * non-secret last-probe status files written by the host credential configurator, and gates
 * every `web/search` and `web/fetch` provider call against the live initiating Agent,
 * host-derived task permit, and durable serialized authorization state.
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu/resident-web-adapter
 */

import { lstat, readFile } from 'node:fs/promises'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import {
  WebError,
  type WebCapabilityReadiness,
  type WebFetchResult,
  type WebSearchResult,
} from '@deepseek-ai/dsh-web'
import {
  cloudWebProviderProbeSchema,
  type CloudWebCapabilityReadiness,
  type CloudWebProviderProbe,
  type CloudWebReadinessSnapshot,
  type OptionalWebCapability,
} from './cloud-release.ts'
import type { CloudDeploymentStore } from './cloud-deployment-store.ts'
import type { PinnedSessionExecution, TenantRuntimeService } from './runtime-service.ts'
import {
  recordAuthorizedSearchResultUrls,
  verifyWebDispatchAgainstPermit,
} from './web-command-permit.ts'

const MAX_PROBE_STATUS_BYTES = 16_384

/** Options controlling resident web readiness inspection. */
export interface ResidentWebReadinessOptions {
  /** Optional path to a non-secret regular JSON file recording the last authenticated search probe. */
  readonly webSearchProbeStatusPath?: string | undefined
}

async function readProbeStatusFile(path: string | undefined): Promise<CloudWebProviderProbe | null> {
  if (path === undefined || path.trim() === '') return null
  try {
    const info = await lstat(path)
    if (info.isSymbolicLink() || !info.isFile() || info.size > MAX_PROBE_STATUS_BYTES) return null
    const raw = await readFile(path, 'utf8')
    const parsed = cloudWebProviderProbeSchema.safeParse(JSON.parse(raw))
    return parsed.success ? parsed.data : null
  } catch {
    // Missing, unreadable, or malformed probe files stay null without blocking non-network readiness.
    return null
  }
}

function toCloudWebCapabilityReadiness(
  capability: 'search' | 'fetch',
  toolName: OptionalWebCapability,
  toolRegistered: boolean,
  runtimeReadiness: WebCapabilityReadiness | undefined,
  lastProbe: CloudWebProviderProbe | null,
): CloudWebCapabilityReadiness {
  if (runtimeReadiness === undefined) {
    return {
      capability,
      toolRegistered,
      ready: false,
      providerId: null,
      configuredProviderId: null,
      registered: false,
      configured: false,
      credentialRequired: capability === 'search',
      credentialPresent: false,
      credentialRef: null,
      code: toolRegistered ? 'WEB_PROVIDER_UNAVAILABLE' : 'WEB_TOOL_NOT_REGISTERED',
      reason: toolRegistered
        ? `Web ${capability} service is not mounted in this resident runtime`
        : `Model tool '${toolName}' is not registered in this resident runtime`,
      lastProbe,
    }
  }
  if (!toolRegistered) {
    return {
      capability,
      toolRegistered: false,
      ready: false,
      providerId: runtimeReadiness.providerId,
      configuredProviderId: runtimeReadiness.configuredProviderId,
      registered: runtimeReadiness.registered,
      configured: runtimeReadiness.configured,
      credentialRequired: runtimeReadiness.credentialRequired,
      credentialPresent: runtimeReadiness.credentialPresent,
      credentialRef: runtimeReadiness.credentialRef,
      code: 'WEB_TOOL_NOT_REGISTERED',
      reason: `Model tool '${toolName}' is not registered in this resident runtime`,
      lastProbe,
    }
  }
  return {
    capability,
    toolRegistered: true,
    ready: runtimeReadiness.ready,
    providerId: runtimeReadiness.providerId,
    configuredProviderId: runtimeReadiness.configuredProviderId,
    registered: runtimeReadiness.registered,
    configured: runtimeReadiness.configured,
    credentialRequired: runtimeReadiness.credentialRequired,
    credentialPresent: runtimeReadiness.credentialPresent,
    credentialRef: runtimeReadiness.credentialRef,
    code: runtimeReadiness.code,
    reason: runtimeReadiness.reason,
    lastProbe,
  }
}

/**
 * Inspect local tool registration and non-network web provider readiness for the resident runtime.
 * Credential presence is reported separately from any recorded live probe outcome.
 *
 * @param ctx - Cordis context owning `tools` and optional `web` service.
 * @param options - Optional non-secret probe status file location.
 * @returns Non-secret web search and fetch readiness snapshot.
 */
export async function inspectResidentWebReadiness(
  ctx: Context,
  options: ResidentWebReadinessOptions = {},
): Promise<CloudWebReadinessSnapshot> {
  const web = ctx.get('web')
  const searchToolRegistered = ctx.tools.get('web_search') !== undefined
  const fetchToolRegistered = ctx.tools.get('web_fetch') !== undefined
  const searchReadiness = await web?.inspectSearchReadiness()
  const fetchReadiness = await web?.inspectFetchReadiness()
  const lastSearchProbe = await readProbeStatusFile(options.webSearchProbeStatusPath)
  return {
    search: toCloudWebCapabilityReadiness('search', 'web_search', searchToolRegistered, searchReadiness, lastSearchProbe),
    fetch: toCloudWebCapabilityReadiness('fetch', 'web_fetch', fetchToolRegistered, fetchReadiness, null),
    groupWebGrantsSupported: true,
  }
}

/** Optional test/runtime hooks for observing live resident web adapter dispatch stages. */
export interface ResidentWebAdapterOptions {
  /** Check whether static `TaskAuthority` grants the current pinned delivery. */
  readonly hasStaticTaskAuthorityGrant?: ((pinned: PinnedSessionExecution) => boolean) | undefined
  /** Optional deterministic hook invoked after reservation and before invoking the provider. */
  readonly onBeforeProviderCall?: ((info: {
    readonly capability: OptionalWebCapability
    readonly deliveryKey: string
    readonly auditSeq: number
  }) => Promise<void> | void) | undefined
  /** Optional deterministic hook invoked after provider returns and before post-dispatch authorization recheck. */
  readonly onAfterProviderCallBeforeRecheck?: ((info: {
    readonly capability: OptionalWebCapability
    readonly deliveryKey: string
    readonly auditSeq: number
  }) => Promise<void> | void) | undefined
}

function resolveLivePinnedExecution(
  ctx: Context,
  service: TenantRuntimeService,
): { readonly agent: Agent; readonly pinned: PinnedSessionExecution } {
  const agents = ctx.get('agents')
  const agent = agents?.currentInitiator()
  if (agent === undefined) {
    throw new WebError('Public web access requires a live initiating IM task agent', 'WEB_AUTHORIZATION_DENIED')
  }
  const liveAgent = agents?.get(agent.session.id)
  if (liveAgent !== agent) {
    throw new WebError('Initiating IM agent is no longer active', 'WEB_AUTHORIZATION_DENIED')
  }
  const pinned = service.resolvePinnedSession(agent.session.id, agent.session.header.parentSession)
  if (pinned === undefined) {
    throw new WebError('Public web access is only available to approved published cloud employees', 'WEB_AUTHORIZATION_DENIED')
  }
  if (pinned.role !== 'private') {
    throw new WebError('Standing teams are not permitted to invoke Phase A public web capabilities', 'WEB_AUTHORIZATION_DENIED')
  }
  const ownerReceipt = service.ownerOf(agent)
  if (ownerReceipt !== undefined && ownerReceipt.deliveryKey !== pinned.deliveryKey) {
    throw new WebError('Initiating agent ownership does not match pinned task delivery', 'WEB_AUTHORIZATION_DENIED')
  }
  return { agent, pinned }
}

function buildAuthorizationInput(
  pinned: PinnedSessionExecution,
  capability: OptionalWebCapability,
  hasStaticTaskAuthorityGrant?: (pinned: PinnedSessionExecution) => boolean,
) {
  return {
    deliveryKey: pinned.deliveryKey,
    taskId: pinned.taskId,
    revisionId: pinned.revisionId,
    generation: pinned.generation,
    projectCode: pinned.projectCode,
    employeeId: pinned.employeeId,
    actor: pinned.actorId,
    audience: pinned.audience,
    capability,
    audienceScope: pinned.audienceScope,
    destination: pinned.destination,
    boundGroupChatId: pinned.boundGroupChatId,
    boundRouteId: pinned.boundRouteId,
    identity: pinned.identity,
    hasStaticTaskAuthorityGrant: hasStaticTaskAuthorityGrant?.(pinned) ?? false,
  }
}

function classifyProviderFailureCode(error: unknown): string {
  if (error instanceof WebError) return error.code
  if (error instanceof Error && error.name.trim() !== '') return error.name.slice(0, 64)
  return 'WEB_PROVIDER_FAILED'
}

/**
 * Install Cordis `web/search` and `web/fetch` waterfall guards that authorize every outbound
 * public web provider call against the live initiating Agent, host-derived task permit,
 * and durable serialized authorization state.
 *
 * @param ctx - Cordis context owning `agents`, `web`, and lifecycle effects.
 * @param service - Tenant runtime service tracking pinned executions and ownership.
 * @param store - Sole-writer cloud deployment store owning monotonic disablement and audit state.
 * @param options - Optional static grant predicate and deterministic dispatch hooks.
 * @returns Disposer unregistering both provider-dispatch waterfall guards.
 */
export function installResidentWebAdapter(
  ctx: Context,
  service: TenantRuntimeService,
  store: CloudDeploymentStore,
  options: ResidentWebAdapterOptions = {},
): () => void {
  const disposeSearch = ctx.on('web/search', async (dispatch, next): Promise<WebSearchResult> => {
    const { pinned } = resolveLivePinnedExecution(ctx, service)
    const permitCheck = verifyWebDispatchAgainstPermit(
      pinned.webPermit,
      'web_search',
      dispatch.request.query,
      false,
    )
    if (!permitCheck.allowed) {
      await store.recordWebDispatchOutcome({
        deliveryKey: pinned.deliveryKey,
        taskId: pinned.taskId,
        revisionId: pinned.revisionId,
        generation: pinned.generation,
        employeeId: pinned.employeeId,
        actor: pinned.actorId,
        audience: pinned.audience,
        capability: 'web_search',
        outcome: 'denied',
        reasonCode: permitCheck.code,
        destination: pinned.destination,
      })
      throw new WebError(permitCheck.reason, 'WEB_PERMIT_DENIED')
    }
    dispatch.request = {
      query: permitCheck.canonicalArgument,
      ...(dispatch.request.maxResults !== undefined ? { maxResults: dispatch.request.maxResults } : {}),
    }
    const authInput = buildAuthorizationInput(pinned, 'web_search', options.hasStaticTaskAuthorityGrant)
    const reservation = await store.reserveWebDispatch(authInput)
    if (!reservation.allowed) {
      if (pinned.webPermit !== undefined && (reservation.code === 'CAPABILITY_DISABLED' || reservation.code === 'GRANT_REVOKED')) {
        pinned.webPermit.revokedDuringExecution = true
      }
      throw new WebError(reservation.reason, 'WEB_AUTHORIZATION_DENIED')
    }
    await options.onBeforeProviderCall?.({
      capability: 'web_search',
      deliveryKey: pinned.deliveryKey,
      auditSeq: reservation.auditSeq,
    })
    const recheck = await store.recheckWebDispatch(authInput)
    if (!recheck.allowed) {
      if (pinned.webPermit !== undefined) pinned.webPermit.revokedDuringExecution = true
      await store.completeWebDispatch({ ...authInput, auditSeq: reservation.auditSeq })
      throw new WebError(recheck.reason, 'WEB_AUTHORIZATION_REVOKED')
    }
    let result: WebSearchResult
    try {
      result = await next()
    } catch (error) {
      await store.recordWebDispatchOutcome({
        auditSeq: reservation.auditSeq,
        deliveryKey: pinned.deliveryKey,
        taskId: pinned.taskId,
        revisionId: pinned.revisionId,
        generation: pinned.generation,
        employeeId: pinned.employeeId,
        actor: pinned.actorId,
        audience: pinned.audience,
        capability: 'web_search',
        outcome: 'failed',
        reasonCode: classifyProviderFailureCode(error),
        destination: pinned.destination,
      })
      throw error
    }
    await options.onAfterProviderCallBeforeRecheck?.({
      capability: 'web_search',
      deliveryKey: pinned.deliveryKey,
      auditSeq: reservation.auditSeq,
    })
    const completed = await store.completeWebDispatch({
      ...authInput,
      auditSeq: reservation.auditSeq,
    })
    if (!completed.allowed) {
      if (pinned.webPermit !== undefined) pinned.webPermit.revokedDuringExecution = true
      throw new WebError(completed.reason, 'WEB_AUTHORIZATION_REVOKED')
    }
    if (pinned.webPermit !== undefined && result.sources.length > 0) {
      recordAuthorizedSearchResultUrls(
        pinned.webPermit,
        result.sources.map(source => source.url),
      )
    }
    return result
  })

  const disposeFetch = ctx.on('web/fetch', async (dispatch, next): Promise<WebFetchResult> => {
    const { pinned } = resolveLivePinnedExecution(ctx, service)
    const permitCheck = verifyWebDispatchAgainstPermit(
      pinned.webPermit,
      'web_fetch',
      dispatch.request.url,
      pinned.allowedTools.has('web_fetch'),
    )
    if (!permitCheck.allowed) {
      await store.recordWebDispatchOutcome({
        deliveryKey: pinned.deliveryKey,
        taskId: pinned.taskId,
        revisionId: pinned.revisionId,
        generation: pinned.generation,
        employeeId: pinned.employeeId,
        actor: pinned.actorId,
        audience: pinned.audience,
        capability: 'web_fetch',
        outcome: 'denied',
        reasonCode: permitCheck.code,
        destination: pinned.destination,
      })
      throw new WebError(permitCheck.reason, 'WEB_PERMIT_DENIED')
    }
    dispatch.request = {
      url: permitCheck.canonicalArgument,
    }
    const authInput = buildAuthorizationInput(pinned, 'web_fetch', options.hasStaticTaskAuthorityGrant)
    const reservation = await store.reserveWebDispatch(authInput)
    if (!reservation.allowed) {
      if (pinned.webPermit !== undefined && (reservation.code === 'CAPABILITY_DISABLED' || reservation.code === 'GRANT_REVOKED')) {
        pinned.webPermit.revokedDuringExecution = true
      }
      throw new WebError(reservation.reason, 'WEB_AUTHORIZATION_DENIED')
    }
    await options.onBeforeProviderCall?.({
      capability: 'web_fetch',
      deliveryKey: pinned.deliveryKey,
      auditSeq: reservation.auditSeq,
    })
    const recheck = await store.recheckWebDispatch(authInput)
    if (!recheck.allowed) {
      if (pinned.webPermit !== undefined) pinned.webPermit.revokedDuringExecution = true
      await store.completeWebDispatch({ ...authInput, auditSeq: reservation.auditSeq })
      throw new WebError(recheck.reason, 'WEB_AUTHORIZATION_REVOKED')
    }
    let result: WebFetchResult
    try {
      result = await next()
    } catch (error) {
      await store.recordWebDispatchOutcome({
        auditSeq: reservation.auditSeq,
        deliveryKey: pinned.deliveryKey,
        taskId: pinned.taskId,
        revisionId: pinned.revisionId,
        generation: pinned.generation,
        employeeId: pinned.employeeId,
        actor: pinned.actorId,
        audience: pinned.audience,
        capability: 'web_fetch',
        outcome: 'failed',
        reasonCode: classifyProviderFailureCode(error),
        destination: pinned.destination,
      })
      throw error
    }
    await options.onAfterProviderCallBeforeRecheck?.({
      capability: 'web_fetch',
      deliveryKey: pinned.deliveryKey,
      auditSeq: reservation.auditSeq,
    })
    const completed = await store.completeWebDispatch({
      ...authInput,
      auditSeq: reservation.auditSeq,
    })
    if (!completed.allowed) {
      if (pinned.webPermit !== undefined) pinned.webPermit.revokedDuringExecution = true
      throw new WebError(completed.reason, 'WEB_AUTHORIZATION_REVOKED')
    }
    return result
  })

  return () => {
    disposeSearch()
    disposeFetch()
  }
}
