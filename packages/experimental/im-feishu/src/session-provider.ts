/**
 * Tenant-owned agent session provider and durable conversation mapping.
 *
 * Enforces strict fail-closed constraints:
 * 1. Conversation-to-session maps are persisted durably BEFORE publishing an Agent.
 * 2. CWD is canonical, absolute, existing, and owner-private (0700/current UID).
 * 3. Operator identity is validated on every active and restored lookup.
 * 4. Mapping-before-create crashes recover transparently via sessionPersistence.stat.
 * 5. Session log reads check ownership, execute asynchronously, enforce bounded event ceilings,
 *    and ensure read handles are closed in finally.
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu/session-provider
 */

import { randomUUID } from 'node:crypto'
import { lstatSync, realpathSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { z } from 'zod'
import type { Context } from '@deepseek-ai/cordis'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm/brand'
import { SessionHandleClosedError } from '@deepseek-ai/dsh-session-persistence'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import type { DomainFacility, KvTable } from '@deepseek-ai/dsh-storage-domain'
import type { OperatorId } from './types.ts'
import type { AgentSessionProvider } from './runtime-service.ts'
import type { SessionLogSnapshot } from './storage.ts'

interface OptionalAgentPresetRegistry {
  presetOf(session: Agent['session']): string | null
  composedPreset(ctx: Context): string | undefined
  admitSelect(hook: (agent: Agent, agentPreset: string) => void | Promise<void>): () => void
}

function resolveAgentPresetRegistry(ctx: Context): OptionalAgentPresetRegistry | undefined {
  const getService: unknown = Reflect.get(ctx, 'get')
  const candidate: unknown = typeof getService === 'function' ? Reflect.apply(getService, ctx, ['agentPresets']) : undefined
  if (
    typeof candidate === 'object'
    && candidate !== null
    && 'presetOf' in candidate
    && 'composedPreset' in candidate
    && 'admitSelect' in candidate
  ) {
    return candidate as OptionalAgentPresetRegistry
  }
  return undefined
}

/** Agent presets strictly prohibited on IM-admitted conversations (direct local desktop only). */
export const DISALLOWED_IM_AGENT_PRESETS: ReadonlySet<string> = new Set([
  'desktop-operation',
  'desktop-assist',
])

/**
 * Determine whether a preset identity is forbidden on IM-admitted conversations.
 * @param presetId - candidate preset identifier, if any.
 * @returns true when `presetId` resolves to a direct-desktop-only preset.
 */
export function isDisallowedImAgentPreset(presetId: string | null | undefined): boolean {
  if (typeof presetId !== 'string') return false
  const trimmed = presetId.trim()
  return trimmed !== '' && DISALLOWED_IM_AGENT_PRESETS.has(trimmed)
}

/**
 * Raised when an IM session attempts to create, resume, or select a forbidden desktop-only preset.
 */
export class ImDisallowedPresetError extends Error {
  /** Rejected preset identifier. */
  readonly presetId: string

  /**
   * @param presetId - rejected preset identifier.
   */
  constructor(presetId: string) {
    const normalized = presetId.trim()
    super(
      `Local IM admission rejects agent preset '${normalized}': desktop-operation is restricted to direct local desktop sessions`,
    )
    this.name = 'ImDisallowedPresetError'
    this.presetId = normalized
  }
}

/** Schema version for tenant conversation persistence. */
export const TENANT_CONVERSATION_SCHEMA_VERSION = 1

/** Registered domain name for tenant conversation state. */
export const TENANT_CONVERSATION_DOMAIN_NAME = 'im_tenant_conversations'

/** Default maximum event ceiling for asynchronous reconciliation reads. */
export const DEFAULT_MAX_RECONCILIATION_EVENTS = 1000

/** Zod schema validating a durable conversation-to-session record. */
export const conversationRecordSchema = z.object({
  conversationKey: z.string().min(1),
  sessionId: z.string().min(1),
  operatorId: z.string().min(1),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
}).strict()

/** Durable record mapping one external conversation to an internal SessionId. */
export type ConversationRecord = z.infer<typeof conversationRecordSchema>

/** Domain declaration for tenant conversation mapping. */
export const tenantConversationDomainSpec = defineDomain({
  name: TENANT_CONVERSATION_DOMAIN_NAME,
  version: TENANT_CONVERSATION_SCHEMA_VERSION,
  tables: {
    conversations: domainTable<string, ConversationRecord>(conversationRecordSchema),
  },
})

/** Options for configuring the TenantAgentSessionProvider. */
export interface TenantAgentSessionProviderConfig {
  /** Fixed, canonical, owner-only working directory for agents. */
  readonly cwd: string
  /** Optional preset requested for IM sessions; direct-desktop presets are rejected at admission. */
  readonly agentPreset?: string | undefined
  /** Optional model provider configuration. */
  readonly modelSelection?: {
    readonly provider: string
    readonly model: string
    readonly reasoningEffort?: string | undefined
  } | undefined
  /** Maximum allowed reconciliation event rows read from storage. */
  readonly maxReconciliationEvents: number
  /** Confirm the named assistant exists before a bound session is created. */
  readonly ensureAssistant?: (() => Promise<void>) | undefined
  /** Bind a created or resumed execution session to the configured assistant profile. */
  readonly bindAssistant?: ((sessionId: SessionId, cwd: string) => Promise<void>) | undefined
  /** Limit one bound agent to its profile tool selection. Absent when this runtime has no assistant. */
  readonly limitAssistantTools?: ((agent: Agent) => void) | undefined
}

/**
 * Validate that cwd is canonical, absolute, existing, and owner-private (mode 0700, current process UID).
 *
 * @param cwd - Raw working directory path.
 * @returns Canonical resolved path.
 */
function validateCwd(cwd: string): string {
  if (!cwd || typeof cwd !== 'string' || cwd.trim() === '') {
    throw new TypeError('Working directory cwd must be a non-empty string')
  }
  if (!isAbsolute(cwd)) {
    throw new TypeError(`Working directory cwd must be absolute; received '${cwd}'`)
  }
  const resolved = resolve(cwd)
  let canonical: string
  try {
    canonical = realpathSync(resolved)
  } catch (err: unknown) {
    throw new Error(`Working directory cwd '${cwd}' does not exist or cannot be resolved: ${err instanceof Error ? err.message : String(err)}`)
  }
  if (canonical !== resolved) {
    throw new Error(`Working directory cwd '${cwd}' must be canonical; resolved to '${canonical}'`)
  }
  const stat = lstatSync(canonical)
  if (!stat.isDirectory()) {
    throw new Error(`Working directory cwd '${canonical}' must be a directory`)
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
  if (uid !== undefined && stat.uid !== uid) {
    throw new Error(
      `Working directory cwd '${canonical}' owner UID ${stat.uid} does not match current process UID ${uid}`,
    )
  }
  if ((stat.mode & 0o077) !== 0) {
    throw new Error(
      `Working directory cwd '${canonical}' has insecure permissions ${(stat.mode & 0o777).toString(8)}; must be private to owner (0700)`,
    )
  }
  return canonical
}

/**
 * Session flush did not write because the session was already detached.
 * A failed write is a different error.
 */
export class SessionFlushDetachedError extends Error {
  /** Session that was not live when flush ran. */
  readonly sessionId: string

  /**
   * @param sessionId - Session that was not live when flush ran.
   */
  constructor(sessionId: string) {
    super(`Session flush found session "${sessionId}" detached`)
    this.name = 'SessionFlushDetachedError'
    this.sessionId = sessionId
  }
}

/**
 * Session flush found the write handle already closing.
 * Durability still depends on that close resolving.
 */
export class SessionFlushClosedError extends Error {
  /** Session whose write handle had already started close. */
  readonly sessionId: string

  /**
   * @param sessionId - Session whose write handle had already started close.
   */
  constructor(sessionId: string) {
    super(`Session flush found session "${sessionId}" already closed`)
    this.name = 'SessionFlushClosedError'
    this.sessionId = sessionId
  }
}

function isStoreDetach(error: unknown, sessionId: string): boolean {
  return error instanceof Error && error.message === `session "${sessionId}" is not live in this store`
}

/**
 * Tenant-owned conversation map and agent lifecycle manager.
 */
export class TenantAgentSessionProvider implements AgentSessionProvider {
  private readonly handles = new Map<string, AgentHandle>()
  private readonly ownedSessions = new Set<string>()
  private readonly cwd: string
  private readonly maxReconciliationEvents: number
  private readonly sessions: Context['sessions']
  private readonly agents: Context['agents']
  private readonly llm: Context['llm'] | undefined
  private readonly persistence: Context['sessionPersistence']
  private readonly presets: OptionalAgentPresetRegistry | undefined
  private readonly disposePresetGuard: (() => void) | undefined

  /**
   * @param ctx - Cordis context providing `agents`, `sessions`, and `sessionPersistence` services.
   * @param conversationsTable - Durable KV table storing conversation mappings.
   * @param config - Validated working directory, model selection, and reconciliation limits.
   */
  constructor(
    ctx: Context,
    private readonly conversationsTable: KvTable<string, ConversationRecord>,
    private readonly config: TenantAgentSessionProviderConfig,
  ) {
    if (
      !Number.isSafeInteger(config.maxReconciliationEvents) ||
      config.maxReconciliationEvents <= 0
    ) {
      throw new TypeError(
        `maxReconciliationEvents must be a positive integer, received: ${config.maxReconciliationEvents}`,
      )
    }
    if (isDisallowedImAgentPreset(config.agentPreset)) {
      throw new ImDisallowedPresetError(config.agentPreset as string)
    }
    this.maxReconciliationEvents = config.maxReconciliationEvents
    this.sessions = ctx.sessions
    this.agents = ctx.agents
    this.llm = ctx.get('llm')
    this.persistence = ctx.sessionPersistence
    this.presets = resolveAgentPresetRegistry(ctx)
    this.cwd = validateCwd(config.cwd)
    this.disposePresetGuard = this.presets?.admitSelect((agent: Agent, agentPreset: string) => {
      if (this.ownsSessionId(agent.session.id) && isDisallowedImAgentPreset(agentPreset)) {
        throw new ImDisallowedPresetError(agentPreset)
      }
    })
  }

  private ownsSessionId(sessionId: string): boolean {
    if (this.ownedSessions.has(sessionId)) return true
    for (const handle of this.handles.values()) {
      if (handle.agent.session.id === sessionId) return true
    }
    for (const [, rec] of this.conversationsTable.entries()) {
      if (rec.sessionId === sessionId) return true
    }
    return false
  }

  private assertAllowedAgentPreset(agentCtx: Context, agent: Agent): void {
    const candidates = [
      this.config.agentPreset,
      agent.session.header.agentPreset,
      this.presets?.presetOf(agent.session) ?? undefined,
      this.presets?.composedPreset(agentCtx),
    ]
    for (const candidate of candidates) {
      if (isDisallowedImAgentPreset(candidate)) {
        throw new ImDisallowedPresetError(candidate as string)
      }
    }
  }

  /**
   * Open or resume an Agent for a specific conversation.
   * Durably writes the conversation-to-session mapping BEFORE publishing the Agent.
   * Recovers from crashes between mapping persistence and agent creation using sessionPersistence.stat.
   *
   * @param conversationKey - Canonical conversation identity tuple.
   * @param operatorId - Authorized operator identifier.
   * @param signal - Lifetime signal; aborts before publication if triggered.
   * @param reservedSessionId - Execution session reserved before this call.
   * A new mapping stores it. An existing mapping must already use it.
   * @returns Owned Agent instance.
   */
  /**
   * Confirm the configured assistant before a bound session is reserved.
   * @returns Resolution when the profile is registered.
   */
  ensureAssistant(): Promise<void> {
    return this.config.ensureAssistant?.() ?? Promise.resolve()
  }

  async getOrCreateAgent(
    conversationKey: string,
    operatorId: OperatorId,
    signal: AbortSignal,
    reservedSessionId?: SessionId,
    executionCwd?: string,
    modelOverride?: {
      readonly provider: string
      readonly model: string
      readonly reasoningEffort?: string | undefined
    },
  ): Promise<Agent> {
    signal.throwIfAborted()

    const active = this.handles.get(conversationKey)
    if (active) {
      const activeRecord = this.conversationsTable.get(conversationKey)
      if (!activeRecord) {
        throw new Error(`Active conversation '${conversationKey}' has missing durable mapping`)
      }
      if (activeRecord.sessionId !== active.agent.session.id) {
        throw new Error(
          `Active conversation '${conversationKey}' session mismatch: active '${active.agent.session.id}', durable '${activeRecord.sessionId}'`,
        )
      }
      if (activeRecord.operatorId !== operatorId) {
        throw new Error(
          `Conversation operator mismatch: mapped to '${activeRecord.operatorId}', requested by '${operatorId}'`,
        )
      }
      if (reservedSessionId !== undefined && active.agent.session.id !== reservedSessionId) {
        throw new Error(`Conversation '${conversationKey}' session does not match the reserved execution session`)
      }
      this.assertAllowedAgentPreset(active.agent.ctx, active.agent)
      return active.agent
    }

    const record = this.conversationsTable.get(conversationKey)
    if (record && record.operatorId !== operatorId) {
      throw new Error(
        `Conversation operator mismatch: mapped to '${record.operatorId}', requested by '${operatorId}'`,
      )
    }

    let sessionId: SessionId
    if (record) {
      sessionId = SessionId(record.sessionId)
      if (reservedSessionId !== undefined && sessionId !== reservedSessionId) {
        throw new Error(`Conversation '${conversationKey}' session does not match the reserved execution session`)
      }
    } else {
      // Fresh conversation: persist the reserved or minted SessionId BEFORE publishing the Agent.
      sessionId = reservedSessionId ?? SessionId(randomUUID())
      const now = new Date().toISOString()
      const newRecord: ConversationRecord = {
        conversationKey,
        sessionId,
        operatorId,
        createdAt: now,
        updatedAt: now,
      }
      await this.conversationsTable.put(conversationKey, newRecord)
    }

    signal.throwIfAborted()
    // agents.create notifies listeners immediately. Bind the reserved session before that, and before resume.
    await this.ensureAssistant()
    if (executionCwd !== undefined) await this.config.bindAssistant?.(sessionId, executionCwd)
    signal.throwIfAborted()

    // Mark as owned by this runtime
    this.ownedSessions.add(sessionId)

    const effectiveModel = modelOverride ?? this.config.modelSelection
    let resolvedReasoningEffort: ReasoningEffortId | undefined
    if (effectiveModel?.reasoningEffort !== undefined && effectiveModel.reasoningEffort.trim() !== '') {
      const candidate = ReasoningEffortId(effectiveModel.reasoningEffort.trim())
      const llm = this.llm
      const providerRegistered = llm?.listProviders().some(item => item.id === effectiveModel.provider) ?? false
      if (llm !== undefined && providerRegistered) {
        try {
          await llm.resolveCallConfig({
            provider: effectiveModel.provider,
            model: effectiveModel.model,
            reasoningEffort: candidate,
          }, signal)
          resolvedReasoningEffort = candidate
        } catch (error) {
          if (!(error instanceof LlmError && error.code === 'UNSUPPORTED_REASONING_EFFORT')) {
            throw error
          }
        }
      } else {
        resolvedReasoningEffort = candidate
      }
    }
    const agentOptions = effectiveModel
      ? {
        provider: effectiveModel.provider,
        model: effectiveModel.model,
        ...(resolvedReasoningEffort !== undefined ? { reasoningEffort: resolvedReasoningEffort } : {}),
      }
      : undefined

    // Check persistence stat to choose resume vs create. Mapping-before-create crashes recover transparently.
    const stat = await this.persistence.stat(sessionId)
    let handle: AgentHandle
    if (stat !== undefined) {
      handle = await this.agents.resume({
        resumeSessionId: sessionId,
        ...(agentOptions ? { agentOptions } : {}),
        setup: (agentCtx, agent) => {
          this.assertAllowedAgentPreset(agentCtx, agent)
        },
        signal,
      })
    } else {
      handle = await this.agents.create({
        sessionId,
        meta: {
          cwd: executionCwd ?? this.cwd,
          ...(this.config.agentPreset !== undefined ? { agentPreset: this.config.agentPreset } : {}),
        },
        ...(agentOptions ? { agentOptions } : {}),
        setup: (agentCtx, agent) => {
          this.assertAllowedAgentPreset(agentCtx, agent)
        },
        signal,
      })
    }

    this.config.limitAssistantTools?.(handle.agent)
    this.handles.set(conversationKey, handle)
    return handle.agent
  }

  /**
   * Rotate one conversational DM mapping to a fresh SessionId without disturbing
   * any detached task sessions or active task handles.
   *
   * @param conversationKey - Conversational DM key (`dm:<assistantId>:<personKey>`).
   * @param operatorId - Authorized operator identifier owning this conversation.
   * @returns Previous session identifier (if any) and the newly persisted session identifier.
   */
  async rotateConversation(
    conversationKey: string,
    operatorId: OperatorId,
  ): Promise<{ readonly previousSessionId: string | null; readonly nextSessionId: SessionId }> {
    const existing = this.conversationsTable.get(conversationKey)
    if (existing && existing.operatorId !== operatorId) {
      throw new Error(
        `Conversation operator mismatch: mapped to '${existing.operatorId}', requested by '${operatorId}'`,
      )
    }
    const previousSessionId = existing?.sessionId ?? null
    if (previousSessionId !== null) {
      this.ownedSessions.add(previousSessionId)
    }
    const active = this.handles.get(conversationKey)
    if (active) {
      try {
        await this.flushSession(active.agent.session.id)
      } catch (error) {
        if (!(error instanceof SessionFlushDetachedError || error instanceof SessionFlushClosedError)) throw error
      }
      this.handles.delete(conversationKey)
      await active.dispose()
    }
    const nextSessionId = SessionId(randomUUID())
    const now = new Date().toISOString()
    await this.conversationsTable.put(conversationKey, {
      conversationKey,
      sessionId: nextSessionId,
      operatorId,
      createdAt: now,
      updatedAt: now,
    })
    this.ownedSessions.add(nextSessionId)
    return { previousSessionId, nextSessionId }
  }

  /**
   * Asynchronously read the durable session log snapshot for receipt reconciliation.
   * Requires strict ownership against durable mappings, checks persistence stat,
   * reads up to maxReconciliationEvents + 1, and always closes the handle in finally.
   *
   * @param sessionId - Session identifier.
   * @returns Bounded SessionLogSnapshot, or undefined if not owned or absent in storage.
   */
  async readSessionLog(sessionId: SessionId): Promise<SessionLogSnapshot | undefined> {
    // 1. Ownership check against durable conversation mapping
    let isOwned = this.ownedSessions.has(sessionId)
    if (!isOwned) {
      for (const [, rec] of this.conversationsTable.entries()) {
        if (rec.sessionId === sessionId) {
          isOwned = true
          this.ownedSessions.add(sessionId)
          break
        }
      }
    }
    if (!isOwned) {
      return undefined
    }

    // 2. Missing stat returns undefined
    const stat = await this.persistence.stat(sessionId)
    if (!stat) {
      return undefined
    }

    // 3. Open session log for read
    const handle = await this.persistence.open(sessionId, 'read')
    try {
      const readResult = await handle.read(0, this.maxReconciliationEvents + 1)
      if (readResult.events.length > this.maxReconciliationEvents) {
        throw new Error(
          `Session '${sessionId}' log exceeds maximum reconciliation events limit of ${this.maxReconciliationEvents}`,
        )
      }
      return {
        id: sessionId,
        events: readResult.events,
      }
    } finally {
      await handle.close()
    }
  }

  /**
   * Flush every owned session. An earlier rejection does not skip later sessions.
   * One error is rethrown unchanged. Several failures are aggregated.
   * @returns Completion after every owned flush has been attempted.
   */
  async flushSessions(): Promise<void> {
    const failures: unknown[] = []
    for (const handle of this.handles.values()) {
      try {
        await this.flushSession(handle.agent.session.id)
      } catch (error) {
        failures.push(error)
      }
    }
    if (failures.length === 1) {
      const [primary] = failures
      if (primary instanceof Error) throw primary
      throw new Error('Session flushes failed', { cause: primary })
    }
    if (failures.length > 1) throw new AggregateError(failures, 'Session flushes failed')
  }

  /**
   * Flush one owned live session.
   * A missing handle or a detached session rejects. Neither result is treated as a durable close.
   * @param sessionId - Session still present in this provider's owned set.
   * @returns Completion after the durability listeners settle.
   */
  async flushSession(sessionId: SessionId): Promise<void> {
    const handle = [...this.handles.values()].find(item => item.agent.session.id === sessionId)
    if (!handle) throw new Error(`Failed to flush session '${sessionId}': session is not owned`)
    if (this.sessions.get(sessionId) === undefined) throw new SessionFlushDetachedError(sessionId)
    try {
      const flushed = await this.sessions.flush(handle.agent.session)
      if (!flushed) throw new Error(`Failed to flush session '${sessionId}' to persistent storage`)
    } catch (error) {
      // Only the store's own detach text, and only after the session is gone, is a benign flush.
      if (this.sessions.get(sessionId) === undefined && isStoreDetach(error, sessionId)) {
        throw new SessionFlushDetachedError(sessionId)
      }
      if (error instanceof SessionHandleClosedError && error.sessionId === sessionId) {
        throw new SessionFlushClosedError(sessionId)
      }
      throw error
    }
  }

  /**
   * Cancel and dispose all active agent handles.
   * Handles stay owned until every disposal settles, so a failed close cannot look flushed.
   */
  async dispose(): Promise<void> {
    const handles = Array.from(this.handles.values())
    for (const handle of handles) handle.agent.cancel({ kind: 'user' })
    const settled = await Promise.allSettled(handles.map(h => h.dispose()))
    const failures: unknown[] = []
    for (const result of settled) if (result.status === 'rejected') failures.push(result.reason)
    if (failures.length === 0) {
      this.handles.clear()
      this.disposePresetGuard?.()
    }
    const primary = failures[0]
    if (failures.length === 1) {
      if (primary instanceof Error) throw primary
      throw new Error('Agent handle disposals failed', { cause: primary })
    }
    if (failures.length > 1) throw new AggregateError(failures, 'Agent handle disposals failed')
  }
}

/**
 * Factory creating a TenantAgentSessionProvider from a DomainFacility and Context.
 *
 * @param ctx - Cordis Context.
 * @param facility - DomainFacility for opening the tenant conversation domain.
 * @param config - Working directory, model selection, and reconciliation configuration.
 * @returns Initialized TenantAgentSessionProvider.
 */
export async function createTenantAgentSessionProvider(
  ctx: Context,
  facility: DomainFacility,
  config: TenantAgentSessionProviderConfig,
): Promise<TenantAgentSessionProvider> {
  const domain = await facility.open(tenantConversationDomainSpec)
  return new TenantAgentSessionProvider(ctx, domain.table('conversations'), config)
}
