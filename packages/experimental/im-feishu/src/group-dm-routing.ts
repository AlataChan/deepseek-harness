/**
 * Durable verified private-DM binding store and fail-closed group-to-requester
 * private DM result router for Feishu IM resident execution.
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu/group-dm-routing
 */

import { z } from 'zod'
import { defineDomain, domainTable, type Domain, type KvTable } from '@deepseek-ai/dsh-storage-domain'
import type { IngressDeliveryIdentity } from './delivery-identity.ts'
import { personKey, type VerifiedPerson } from './person-identity.ts'
import {
  dispatchTargetKey,
  dispatchTargetSchema,
  formatDispatchTargetLabel,
  type DispatchTarget,
  type GroupToDmBindingEntry,
  type GroupToDmConfig,
} from './dispatch-target.ts'

/** Storage domain name for opt-in group-to-requester private DM routing state. */
export const GROUP_DM_DOMAIN_NAME = 'im_group_dm_routing'

/** Monotonic storage schema version for `im_group_dm_routing`. */
export const GROUP_DM_SCHEMA_VERSION = 1

const groupDmSendStateSchema = z.enum(['none', 'pending', 'sent', 'unknown', 'suppressed'])

/** Durable verified private DM binding scoped to exact provider/app/tenant/person and allowed targets. */
export const privateDmBindingRecordSchema = z.object({
  bindingKey: z.string().min(1),
  provider: z.literal('feishu'),
  appId: z.string().min(1),
  tenantId: z.string().min(1),
  personKey: z.string().min(1),
  dmChatId: z.string().min(1),
  allowedTargets: z.array(z.string().min(1)).min(1),
  revision: z.number().int().positive(),
  status: z.enum(['active', 'revoked']),
  /** Durable two-phase approval claim ID when created by owner-approved pairing; absent on independent/config bindings. */
  enrollmentClaimId: z.string().min(1).optional(),
  updatedAt: z.string().min(1),
}).strict()

/** One durable private DM binding record. */
export type PrivateDmBindingRecord = z.infer<typeof privateDmBindingRecordSchema>

/** Durable group-to-DM dispatch record pinned at admission and re-checked before every send. */
export const groupDmDispatchRecordSchema = z.object({
  deliveryKey: z.string().min(1),
  groupChatId: z.string().min(1),
  provider: z.literal('feishu'),
  appId: z.string().min(1),
  tenantId: z.string().min(1),
  requesterPersonKey: z.string().min(1),
  requesterSenderId: z.string().min(1),
  target: dispatchTargetSchema,
  targetKey: z.string().min(1),
  mode: z.enum(['dm_result', 'group_notice_only']),
  pinnedDmChatId: z.string().min(1).nullable(),
  pinnedBindingRevision: z.number().int().positive().nullable(),
  taskId: z.string().min(1).nullable(),
  sessionId: z.string().min(1).nullable(),
  snapshotVersion: z.string().min(1).nullable(),
  noticeText: z.string().min(1).nullable(),
  dmSendStatus: groupDmSendStateSchema,
  dmMessageId: z.string().min(1).nullable(),
  groupNoticeStatus: groupDmSendStateSchema,
  groupNoticeMessageId: z.string().min(1).nullable(),
  reason: z.string().nullable(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
}).strict()

/** One durable group-to-DM dispatch record. */
export type GroupDmDispatchRecord = z.infer<typeof groupDmDispatchRecordSchema>

/** Durable record of a Feishu chat ID observed as a group chat (never eligible as a private DM target). */
export const observedGroupChatRecordSchema = z.object({
  chatId: z.string().min(1),
  observedAt: z.string().min(1),
}).strict()

/** One observed group chat record. */
export type ObservedGroupChatRecord = z.infer<typeof observedGroupChatRecordSchema>

/** Durable storage domain specification for opt-in group-to-DM routing. */
export const groupDmDomainSpec = defineDomain({
  name: GROUP_DM_DOMAIN_NAME,
  version: GROUP_DM_SCHEMA_VERSION,
  tables: {
    bindings: domainTable<string, PrivateDmBindingRecord>(privateDmBindingRecordSchema),
    dispatches: domainTable<string, GroupDmDispatchRecord>(groupDmDispatchRecordSchema),
    observed_groups: domainTable<string, ObservedGroupChatRecord>(observedGroupChatRecordSchema),
  },
})

/**
 * Compute the canonical lookup key for a verified person's private DM binding.
 *
 * @param person - Verified Feishu person identity.
 * @returns Deterministic JSON composite key scoped to provider, app, tenant, and person.
 */
export function encodePrivateDmBindingKey(person: VerifiedPerson): string {
  return JSON.stringify([person.provider, person.appId, person.tenantId, personKey(person)])
}

/** Result of evaluating admission for an allowlisted group `@mention` under `groupToDm`. */
export type GroupDmAdmissionDecision =
  | {
    readonly kind: 'admit'
    readonly dmChatId: string
    readonly bindingRevision: number
    readonly target: DispatchTarget
    readonly dispatch: GroupDmDispatchRecord
  }
  | {
    readonly kind: 'pairing_guidance'
    readonly noticeText: string
    readonly dispatch: GroupDmDispatchRecord
  }
  | {
    readonly kind: 'refuse'
    readonly code: 'revoked' | 'grant-mismatch' | 'insufficient-identity'
    readonly reason: string
  }

/** Result of pre-send authorization for a group-to-DM detailed result or bounded group status notice. */
export type GroupDmSendAuthorization =
  | {
    readonly decision: 'allow'
    readonly destinationChatId: string
    readonly destinationKind: 'requester_dm' | 'group_notice'
    readonly dispatchTarget: DispatchTarget
    readonly groupNoticeText: string | null
    readonly reason: null
  }
  | {
    readonly decision: 'deny' | 'uncertain'
    readonly reason: string
  }

/**
 * Format a deterministic, group-safe pairing guidance notice when an authorized group
 * member has no active verified private DM binding for the requested target.
 *
 * @param target - Configured dispatch target.
 * @param selfServicePairing - When true, guides the member to pair on first DM or request access.
 * @returns Bounded Chinese pairing instruction containing zero private content.
 */
export function formatUnpairedPairingGuidance(target: DispatchTarget, selfServicePairing = false): string {
  const instruction = selfServicePairing
    ? '请先与机器人建立一对一私聊并发送任意消息完成自动配对（未获授权成员可在私聊中回复「申请访问」等待项目管理员审批），完成后再在群里重新 @机器人 发起任务。'
    : '请先与机器人建立一对一私聊并完成管理员绑定后，再在群里重新 @机器人 发起任务。'
  return [
    '当前群任务需要通过发起人已验证的一对一私聊发送详细结果，群内不会输出私密正文。',
    `处理目标：${formatDispatchTargetLabel(target)}`,
    instruction,
  ].join('\n')
}

/**
 * Format a bounded, group-safe status notice confirming that detailed results were delivered
 * to the initiating requester's verified private DM. Never includes prompt text or result body.
 *
 * @param dispatch - Pinned durable group-to-DM dispatch record.
 * @returns Bounded group-safe Chinese status line.
 */
export function formatBoundedGroupStatus(dispatch: GroupDmDispatchRecord): string {
  const parts = [
    '任务已完成，详细结果已发送至发起人已验证私聊（群内不展示私密正文）。',
    `处理目标：${formatDispatchTargetLabel(dispatch.target)}`,
  ]
  if (dispatch.taskId !== null) parts.push(`任务编号：${dispatch.taskId.slice(0, 8)}`)
  if (dispatch.snapshotVersion !== null) parts.push(`资料版本：${dispatch.snapshotVersion}`)
  return parts.join('\n')
}

function sameStringSet(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false
  const rightSet = new Set(right)
  return left.every(item => rightSet.has(item))
}

/** Result of an atomic self-service private DM binding activation attempt. */
export type SelfServiceBindingActivationResult =
  | { readonly outcome: 'activated'; readonly binding: PrivateDmBindingRecord }
  | { readonly outcome: 'revoked'; readonly binding: PrivateDmBindingRecord }
  | { readonly outcome: 'conflict'; readonly binding: PrivateDmBindingRecord }

/**
 * Owns verified private DM bindings, admission pinning, pre-send re-verification,
 * and durable send/uncertain settlement for opt-in group-to-DM delivery.
 */
export class GroupDmRouter {
  private chain: Promise<unknown> = Promise.resolve()
  private readonly bindings: KvTable<string, PrivateDmBindingRecord>
  private readonly dispatches: KvTable<string, GroupDmDispatchRecord>
  private readonly observedGroups: KvTable<string, ObservedGroupChatRecord>
  private readonly defaultTargetKey: string

  /**
   * @param domain - Open `im_group_dm_routing` storage domain.
   * @param config - Validated opt-in group-to-DM policy configuration.
   * @param expectedNamespace - Expected provider/app/tenant namespace for fail-closed binding checks.
   * @param now - Clock function for deterministic timestamps.
   */
  constructor(
    domain: Domain<typeof groupDmDomainSpec>,
    readonly config: GroupToDmConfig,
    private readonly expectedNamespace: {
      readonly provider: 'feishu'
      readonly appId: string
      readonly tenantId: string
    },
    private readonly now: () => Date = () => new Date(),
  ) {
    this.bindings = domain.table('bindings')
    this.dispatches = domain.table('dispatches')
    this.observedGroups = domain.table('observed_groups')
    this.defaultTargetKey = dispatchTargetKey(config.target)
  }

  /**
   * Open the router and reconcile administrator-configured private DM bindings once on boot.
   *
   * @param domain - Open `im_group_dm_routing` storage domain.
   * @param config - Validated opt-in group-to-DM policy configuration.
   * @param expectedNamespace - Expected provider/app/tenant namespace.
   * @param now - Optional clock function for deterministic tests.
   * @returns Reconciled router instance.
   */
  static async open(
    domain: Domain<typeof groupDmDomainSpec>,
    config: GroupToDmConfig,
    expectedNamespace: {
      readonly provider: 'feishu'
      readonly appId: string
      readonly tenantId: string
    },
    now: () => Date = () => new Date(),
  ): Promise<GroupDmRouter> {
    const router = new GroupDmRouter(domain, config, expectedNamespace, now)
    await router.reconcileConfiguredBindings(config.privateBindings)
    return router
  }

  /**
   * Whether this group chat ID is managed by this opt-in group-to-DM router.
   *
   * @param chatId - Candidate Feishu group chat ID.
   * @returns True when `groupToDm.enabled` is true and `chatId` matches the allowlisted group.
   */
  isManagedGroup(chatId: string): boolean {
    return this.config.enabled && chatId === this.config.groupChatId
  }

  /**
   * Record that a Feishu chat ID was observed as a group chat so it can never be accepted as a private DM target.
   *
   * @param chatId - Observed group chat ID.
   * @returns Resolution once durable.
   */
  recordObservedGroupChat(chatId: string): Promise<void> {
    return this.enqueue(async () => {
      if (this.observedGroups.get(chatId)) return
      await this.observedGroups.put(chatId, {
        chatId,
        observedAt: this.now().toISOString(),
      })
    })
  }

  /**
   * Whether `chatId` is the configured source group or any other durably observed group chat.
   *
   * @param chatId - Candidate chat ID.
   * @returns True when `chatId` is a known group chat and must never receive private DM results.
   */
  isObservedGroupChat(chatId: string): boolean {
    return chatId === this.config.groupChatId || this.observedGroups.get(chatId) !== undefined
  }

  /**
   * Reconcile configured private DM bindings on boot.
   * Missing bindings are inserted at revision 1; configured revocations revoke active rows;
   * changing `dmChatId` or `allowedTargets` increments `revision` so in-flight pinned dispatches
   * detect stale bindings and fail closed. A locally revoked row is never silently reactivated.
   *
   * @param entries - Configured binding entries from deployment config.
   * @returns Resolution once reconciliation is durable.
   */
  async reconcileConfiguredBindings(entries: readonly GroupToDmBindingEntry[]): Promise<void> {
    await this.enqueue(async () => {
      const stamp = this.now().toISOString()
      if (!this.observedGroups.get(this.config.groupChatId)) {
        await this.observedGroups.put(this.config.groupChatId, { chatId: this.config.groupChatId, observedAt: stamp })
      }
      for (const entry of entries) {
        if (
          entry.person.appId !== this.expectedNamespace.appId
          || entry.person.tenantId !== this.expectedNamespace.tenantId
        ) {
          throw new Error('Group-to-DM private binding namespace does not match configured assistant tenant/app')
        }
        if (this.isObservedGroupChat(entry.dmChatId)) {
          throw new Error(`Group-to-DM private binding dmChatId '${entry.dmChatId}' refers to a group chat`)
        }
        const key = encodePrivateDmBindingKey(entry.person)
        const targets = [...new Set(entry.allowedTargets ?? [this.defaultTargetKey])]
        const existing = this.bindings.get(key)
        const wantsRevoked = entry.revokedAt !== undefined && entry.revokedAt !== null
        if (!existing) {
          await this.bindings.put(key, {
            bindingKey: key,
            provider: 'feishu',
            appId: entry.person.appId,
            tenantId: entry.person.tenantId,
            personKey: personKey(entry.person),
            dmChatId: entry.dmChatId,
            allowedTargets: targets,
            revision: 1,
            status: wantsRevoked ? 'revoked' : 'active',
            updatedAt: stamp,
          })
          continue
        }
        // Never silently re-activate a durably revoked binding on boot.
        if (existing.status === 'revoked') continue
        if (wantsRevoked) {
          await this.bindings.update(key, current => ({
            ...current,
            status: 'revoked',
            revision: current.revision + 1,
            updatedAt: stamp,
          }))
          continue
        }
        if (
          existing.dmChatId !== entry.dmChatId
          || !sameStringSet(existing.allowedTargets, targets)
          || existing.enrollmentClaimId !== undefined
        ) {
          await this.bindings.update(key, (current) => {
            const { enrollmentClaimId: _cleared, ...base } = current
            return {
              ...base,
              dmChatId: entry.dmChatId,
              allowedTargets: targets,
              revision: current.revision + 1,
              updatedAt: stamp,
            }
          })
        }
      }
    })
  }

  /**
   * Administratively create, update, or reactivate a verified private DM binding.
   * Always increments `revision` when updating an existing row so prior pinned dispatches fail closed.
   *
   * @param params - Verified person, DM chat ID, and optional target allowlist.
   * @returns Persisted binding record.
   */
  upsertBinding(params: {
    readonly person: VerifiedPerson
    readonly dmChatId: string
    readonly allowedTargets?: readonly string[] | undefined
  }): Promise<PrivateDmBindingRecord> {
    return this.enqueue(async () => {
      if (
        params.person.appId !== this.expectedNamespace.appId
        || params.person.tenantId !== this.expectedNamespace.tenantId
      ) {
        throw new Error('Private DM binding namespace does not match configured tenant/app')
      }
      if (this.isObservedGroupChat(params.dmChatId)) {
        throw new Error(`Private DM binding dmChatId '${params.dmChatId}' refers to a group chat`)
      }
      const key = encodePrivateDmBindingKey(params.person)
      const targets = [...new Set(params.allowedTargets ?? [this.defaultTargetKey])]
      if (targets.length === 0) throw new Error('Private DM binding requires at least one allowed target')
      const stamp = this.now().toISOString()
      const existing = this.bindings.get(key)
      const record: PrivateDmBindingRecord = {
        bindingKey: key,
        provider: 'feishu',
        appId: params.person.appId,
        tenantId: params.person.tenantId,
        personKey: personKey(params.person),
        dmChatId: params.dmChatId,
        allowedTargets: targets,
        revision: existing ? existing.revision + 1 : 1,
        status: 'active',
        updatedAt: stamp,
      }
      await this.bindings.put(key, record)
      return record
    })
  }

  /**
   * Atomically activate or extend a verified private DM binding for self-service pairing or
   * owner-approved access. Runs inside the serialized router queue, never reactivates a
   * durably `revoked` row, and never overwrites an `active` row bound to a different DM chat.
   *
   * @param params - Verified person, DM chat ID, and optional target allowlist to add.
   * @returns Atomic outcome (`activated`, `revoked`, or `conflict`) with the authoritative row.
   */
  activateSelfServiceBinding(params: {
    readonly person: VerifiedPerson
    readonly dmChatId: string
    readonly allowedTargets?: readonly string[] | undefined
    readonly claimId?: string | undefined
  }): Promise<SelfServiceBindingActivationResult> {
    return this.enqueue(async () => {
      if (
        params.person.appId !== this.expectedNamespace.appId
        || params.person.tenantId !== this.expectedNamespace.tenantId
      ) {
        throw new Error('Private DM binding namespace does not match configured tenant/app')
      }
      if (this.isObservedGroupChat(params.dmChatId)) {
        throw new Error(`Private DM binding dmChatId '${params.dmChatId}' refers to a group chat`)
      }
      const key = encodePrivateDmBindingKey(params.person)
      const existing = this.bindings.get(key)
      if (existing?.status === 'revoked') {
        return { outcome: 'revoked', binding: existing }
      }
      if (existing?.status === 'active' && existing.dmChatId !== params.dmChatId) {
        return { outcome: 'conflict', binding: existing }
      }
      const requestedTargets = params.allowedTargets ?? [this.defaultTargetKey]
      const targets = [...new Set([...(existing?.allowedTargets ?? []), ...requestedTargets])]
      if (targets.length === 0) throw new Error('Private DM binding requires at least one allowed target')
      if (existing?.status === 'active' && existing.dmChatId === params.dmChatId
        && sameStringSet(existing.allowedTargets, targets)) {
        return { outcome: 'activated', binding: existing }
      }
      const stamp = this.now().toISOString()
      const preservedClaim = existing !== undefined ? existing.enrollmentClaimId : params.claimId
      const record: PrivateDmBindingRecord = {
        bindingKey: key,
        provider: 'feishu',
        appId: params.person.appId,
        tenantId: params.person.tenantId,
        personKey: personKey(params.person),
        dmChatId: params.dmChatId,
        allowedTargets: targets,
        revision: existing ? existing.revision + 1 : 1,
        status: 'active',
        ...(preservedClaim !== undefined ? { enrollmentClaimId: preservedClaim } : {}),
        updatedAt: stamp,
      }
      await this.bindings.put(key, record)
      return { outcome: 'activated', binding: record }
    })
  }

  /**
   * Compensate an unconfirmed active private-DM binding created by an interrupted two-phase
   * approval that failed closed before reaching `approved`. Runs inside the serialized queue
   * and deletes the row ONLY when `status === 'active'`, `dmChatId` matches, AND
   * `enrollmentClaimId === params.claimId`, preserving any independently created or replaced binding.
   *
   * @param params - Verified person, DM chat ID, and durable enrollment claim ID.
   * @returns True when the matching claimed active binding was deleted; false otherwise.
   */
  rollbackSelfServiceBinding(params: {
    readonly person: VerifiedPerson
    readonly dmChatId: string
    readonly claimId: string
  }): Promise<boolean> {
    return this.enqueue(async () => {
      if (
        params.person.appId !== this.expectedNamespace.appId
        || params.person.tenantId !== this.expectedNamespace.tenantId
      ) {
        return false
      }
      const key = encodePrivateDmBindingKey(params.person)
      const existing = this.bindings.get(key)
      if (
        !existing
        || existing.status === 'revoked'
        || existing.dmChatId !== params.dmChatId
        || existing.enrollmentClaimId !== params.claimId
      ) {
        return false
      }
      await this.bindings.delete(key)
      return true
    })
  }

  /**
   * Durably revoke a verified person's private DM binding and bump its revision.
   *
   * @param person - Verified Feishu person whose DM binding is revoked.
   * @returns True if an existing active binding was revoked; false otherwise.
   */
  revokeBinding(person: VerifiedPerson): Promise<boolean> {
    return this.enqueue(async () => {
      const key = encodePrivateDmBindingKey(person)
      const existing = this.bindings.get(key)
      if (!existing || existing.status === 'revoked') return false
      await this.bindings.update(key, current => ({
        ...current,
        status: 'revoked',
        revision: current.revision + 1,
        updatedAt: this.now().toISOString(),
      }))
      return true
    })
  }

  /**
   * Look up the current private DM binding record for a verified person.
   *
   * @param person - Verified person identity.
   * @returns Binding record (active or revoked), or undefined if unpaired.
   */
  getBinding(person: VerifiedPerson): PrivateDmBindingRecord | undefined {
    return this.bindings.get(encodePrivateDmBindingKey(person))
  }

  /**
   * Look up the current private DM binding record by canonical `personKey` within this router's namespace.
   *
   * @param canonicalPersonKey - Canonical person key from `personKey(...)`.
   * @returns Binding record (active or revoked), or undefined if unpaired.
   */
  getBindingByPersonKey(canonicalPersonKey: string): PrivateDmBindingRecord | undefined {
    const key = JSON.stringify([
      this.expectedNamespace.provider,
      this.expectedNamespace.appId,
      this.expectedNamespace.tenantId,
      canonicalPersonKey,
    ])
    return this.bindings.get(key)
  }

  /**
   * Look up the currently active verified private DM chat ID for a person in this namespace.
   *
   * @param person - Verified person identity.
   * @returns Active DM chat ID, or undefined when unpaired, revoked, or mismatched namespace.
   */
  activeDmChatFor(person: VerifiedPerson): string | undefined {
    if (
      person.appId !== this.expectedNamespace.appId
      || person.tenantId !== this.expectedNamespace.tenantId
    ) {
      return undefined
    }
    const record = this.bindings.get(encodePrivateDmBindingKey(person))
    if (!record || record.status !== 'active') return undefined
    return record.dmChatId
  }

  /**
   * Snapshot all durable private DM bindings.
   *
   * @returns Stored binding records.
   */
  listBindings(): readonly PrivateDmBindingRecord[] {
    return Array.from(this.bindings.entries(), ([, record]) => record)
  }

  /**
   * Read one durable group-to-DM dispatch record by canonical delivery key.
   *
   * @param deliveryKey - Canonical ingress delivery key.
   * @returns Stored dispatch record, or undefined if this delivery is not group-to-DM routed.
   */
  getDispatch(deliveryKey: string): GroupDmDispatchRecord | undefined {
    return this.dispatches.get(deliveryKey)
  }

  /**
   * Snapshot all durable group-to-DM dispatch records.
   *
   * @returns Stored dispatch records.
   */
  listDispatches(): readonly GroupDmDispatchRecord[] {
    return Array.from(this.dispatches.entries(), ([, record]) => record)
  }

  /**
   * Evaluate admission for an allowlisted group `@mention` and pin the verified DM binding revision.
   * Idempotent for retries of the same canonical `deliveryKey`.
   *
   * @param params - Verified delivery identity, person, project grant check, and optional target override.
   * @returns Admit with pinned DM binding, deterministic pairing guidance, or fail-closed refusal.
   */
  evaluateAdmission(params: {
    readonly deliveryKey: string
    readonly identity: IngressDeliveryIdentity
    readonly person: VerifiedPerson
    readonly hasProjectGrant: boolean
    readonly target?: DispatchTarget | undefined
  }): Promise<GroupDmAdmissionDecision> {
    return this.enqueue(async () => {
      const target = params.target ?? this.config.target
      const targetKey = dispatchTargetKey(target)
      const requesterKey = personKey(params.person)

      if (params.identity.provider !== 'feishu' || params.identity.chatType !== 'group') {
        return { kind: 'refuse', code: 'insufficient-identity', reason: 'Group-to-DM routing accepts only Feishu group messages' }
      }
      if (!this.isManagedGroup(params.identity.chatId)) {
        return { kind: 'refuse', code: 'grant-mismatch', reason: 'Group is not allowlisted for group-to-DM delivery' }
      }
      if (
        params.identity.appId !== this.expectedNamespace.appId
        || params.identity.tenantId !== this.expectedNamespace.tenantId
        || params.person.appId !== this.expectedNamespace.appId
        || params.person.tenantId !== this.expectedNamespace.tenantId
      ) {
        return { kind: 'refuse', code: 'grant-mismatch', reason: 'Group event tenant or app does not match configured binding namespace' }
      }
      if (!params.hasProjectGrant) {
        return { kind: 'refuse', code: 'revoked', reason: 'Requester does not hold an active project grant' }
      }

      const existing = this.dispatches.get(params.deliveryKey)
      if (existing) {
        if (
          existing.groupChatId !== params.identity.chatId
          || existing.requesterPersonKey !== requesterKey
          || existing.targetKey !== targetKey
        ) {
          return { kind: 'refuse', code: 'grant-mismatch', reason: 'Delivery is already pinned to another group-to-DM dispatch' }
        }
        if (existing.mode === 'group_notice_only') {
          return {
            kind: 'pairing_guidance',
            noticeText: existing.noticeText ?? formatUnpairedPairingGuidance(existing.target, this.config.selfServicePairing),
            dispatch: existing,
          }
        }
        if (existing.pinnedDmChatId === null || existing.pinnedBindingRevision === null) {
          return { kind: 'refuse', code: 'insufficient-identity', reason: 'Pinned DM binding metadata is incomplete' }
        }
        return {
          kind: 'admit',
          dmChatId: existing.pinnedDmChatId,
          bindingRevision: existing.pinnedBindingRevision,
          target: existing.target,
          dispatch: existing,
        }
      }

      const binding = this.bindings.get(encodePrivateDmBindingKey(params.person))
      const bindingValid = binding !== undefined
        && binding.status === 'active'
        && binding.appId === params.identity.appId
        && binding.tenantId === params.identity.tenantId
        && binding.personKey === requesterKey
        && binding.allowedTargets.includes(targetKey)
        && !this.isObservedGroupChat(binding.dmChatId)

      if (!bindingValid) {
        const denyReason = binding === undefined
          ? 'Requester has no verified private DM binding for this target'
          : binding.status === 'revoked'
            ? 'Requester private DM binding has been revoked'
            : `Requester private DM binding does not authorize target '${targetKey}'`
        if (this.config.unpairedPolicy === 'refuse') {
          return { kind: 'refuse', code: 'insufficient-identity', reason: denyReason }
        }
        const stamp = this.now().toISOString()
        const noticeText = formatUnpairedPairingGuidance(target, this.config.selfServicePairing)
        const dispatch: GroupDmDispatchRecord = {
          deliveryKey: params.deliveryKey,
          groupChatId: params.identity.chatId,
          provider: 'feishu',
          appId: params.identity.appId,
          tenantId: params.identity.tenantId,
          requesterPersonKey: requesterKey,
          requesterSenderId: params.identity.senderId,
          target,
          targetKey,
          mode: 'group_notice_only',
          pinnedDmChatId: null,
          pinnedBindingRevision: null,
          taskId: null,
          sessionId: null,
          snapshotVersion: null,
          noticeText,
          dmSendStatus: 'none',
          dmMessageId: null,
          groupNoticeStatus: 'pending',
          groupNoticeMessageId: null,
          reason: denyReason,
          createdAt: stamp,
          updatedAt: stamp,
        }
        await this.dispatches.put(params.deliveryKey, dispatch)
        return { kind: 'pairing_guidance', noticeText, dispatch }
      }

      const stamp = this.now().toISOString()
      const dispatch: GroupDmDispatchRecord = {
        deliveryKey: params.deliveryKey,
        groupChatId: params.identity.chatId,
        provider: 'feishu',
        appId: params.identity.appId,
        tenantId: params.identity.tenantId,
        requesterPersonKey: requesterKey,
        requesterSenderId: params.identity.senderId,
        target,
        targetKey,
        mode: 'dm_result',
        pinnedDmChatId: binding.dmChatId,
        pinnedBindingRevision: binding.revision,
        taskId: null,
        sessionId: null,
        snapshotVersion: null,
        noticeText: null,
        dmSendStatus: 'pending',
        dmMessageId: null,
        groupNoticeStatus: this.config.groupStatusNotice ? 'pending' : 'none',
        groupNoticeMessageId: null,
        reason: null,
        createdAt: stamp,
        updatedAt: stamp,
      }
      await this.dispatches.put(params.deliveryKey, dispatch)
      return {
        kind: 'admit',
        dmChatId: binding.dmChatId,
        bindingRevision: binding.revision,
        target,
        dispatch,
      }
    })
  }

  /**
   * Attach reserved task/session/snapshot metadata to an admitted group-to-DM dispatch record.
   *
   * @param deliveryKey - Canonical ingress delivery key.
   * @param details - Task ID, execution session ID, and pinned snapshot version.
   * @returns Updated dispatch record, or undefined if no dispatch exists for this delivery.
   */
  attachExecution(deliveryKey: string, details: {
    readonly taskId: string
    readonly sessionId: string
    readonly snapshotVersion: string | null
  }): Promise<GroupDmDispatchRecord | undefined> {
    return this.enqueue(async () => {
      const existing = this.dispatches.get(deliveryKey)
      if (!existing) return undefined
      return this.dispatches.update(deliveryKey, current => ({
        ...current,
        taskId: details.taskId,
        sessionId: details.sessionId,
        snapshotVersion: details.snapshotVersion,
        updatedAt: this.now().toISOString(),
      }))
    })
  }

  /**
   * Re-check current project grant, verified private DM binding, exact tenant/app/target,
   * pinned revision/chatId (rejecting stale or rotated bindings), and durable uncertain holds
   * immediately before ingress sends either the private DM detailed result or the bounded group notice.
   *
   * @param params - Delivery identity, person, grant status, and send purpose.
   * @returns Allow with explicit verified destination chatId, deny (suppressed), or uncertain hold.
   */
  authorizeSend(params: {
    readonly deliveryKey: string
    readonly identity: IngressDeliveryIdentity
    readonly person: VerifiedPerson
    readonly hasProjectGrant: boolean
    readonly purpose: 'dm_result' | 'group_notice'
  }): Promise<GroupDmSendAuthorization> {
    return this.enqueue(async () => {
      const dispatch = this.dispatches.get(params.deliveryKey)
      if (!dispatch) {
        return { decision: 'deny', reason: 'No group-to-DM dispatch record exists for this delivery' }
      }
      const requesterKey = personKey(params.person)
      if (
        params.identity.provider !== dispatch.provider
        || params.identity.appId !== dispatch.appId
        || params.identity.tenantId !== dispatch.tenantId
        || params.identity.chatId !== dispatch.groupChatId
        || requesterKey !== dispatch.requesterPersonKey
      ) {
        return { decision: 'deny', reason: 'Delivery identity does not match pinned group-to-DM dispatch' }
      }

      if (dispatch.mode === 'group_notice_only') {
        if (dispatch.groupNoticeStatus === 'unknown') {
          return { decision: 'uncertain', reason: 'Group pairing guidance confirmation was lost; held without auto-replay' }
        }
        if (dispatch.groupNoticeStatus === 'sent') {
          return { decision: 'deny', reason: 'Group pairing guidance was already sent' }
        }
        if (dispatch.groupNoticeStatus === 'suppressed') {
          return { decision: 'deny', reason: dispatch.reason ?? 'Group pairing guidance was suppressed' }
        }
        if (!params.hasProjectGrant) {
          await this.suppressGroupNotice(params.deliveryKey, 'Project grant revoked before group pairing guidance')
          return { decision: 'deny', reason: 'Project grant revoked before group pairing guidance' }
        }
        return {
          decision: 'allow',
          destinationChatId: dispatch.groupChatId,
          destinationKind: 'group_notice',
          dispatchTarget: dispatch.target,
          groupNoticeText: null,
          reason: null,
        }
      }

      if (params.purpose === 'group_notice') {
        if (dispatch.dmSendStatus !== 'sent') {
          return {
            decision: 'deny',
            reason: 'Group status notice withheld because private DM delivery is not confirmed',
          }
        }
        if (dispatch.groupNoticeStatus === 'unknown') {
          return { decision: 'uncertain', reason: 'Group status notice confirmation was lost; held without auto-replay' }
        }
        if (dispatch.groupNoticeStatus === 'sent') {
          return { decision: 'deny', reason: 'Group status notice was already sent' }
        }
        if (dispatch.groupNoticeStatus === 'suppressed' || dispatch.groupNoticeStatus === 'none') {
          return { decision: 'deny', reason: dispatch.reason ?? 'Group status notice is not enabled or was suppressed' }
        }
        if (!params.hasProjectGrant) {
          await this.suppressGroupNotice(params.deliveryKey, 'Project grant revoked before group status notice')
          return { decision: 'deny', reason: 'Project grant revoked before group status notice' }
        }
        return {
          decision: 'allow',
          destinationChatId: dispatch.groupChatId,
          destinationKind: 'group_notice',
          dispatchTarget: dispatch.target,
          groupNoticeText: null,
          reason: null,
        }
      }

      // purpose === 'dm_result'
      if (dispatch.dmSendStatus === 'unknown') {
        return { decision: 'uncertain', reason: 'Private DM send confirmation was lost; held without auto-replay' }
      }
      if (dispatch.dmSendStatus === 'sent') {
        return { decision: 'deny', reason: 'Private DM result was already sent' }
      }
      if (dispatch.dmSendStatus === 'suppressed') {
        return { decision: 'deny', reason: dispatch.reason ?? 'Private DM result was suppressed' }
      }
      if (!params.hasProjectGrant) {
        await this.suppressDmSend(params.deliveryKey, 'Project grant revoked before private DM delivery')
        return { decision: 'deny', reason: 'Project grant revoked before private DM delivery' }
      }

      const binding = this.bindings.get(encodePrivateDmBindingKey(params.person))
      if (!binding) {
        await this.suppressDmSend(params.deliveryKey, 'Verified private DM binding is no longer present')
        return { decision: 'deny', reason: 'Verified private DM binding is no longer present' }
      }
      if (binding.status !== 'active') {
        await this.suppressDmSend(params.deliveryKey, 'Verified private DM binding was revoked before delivery')
        return { decision: 'deny', reason: 'Verified private DM binding was revoked before delivery' }
      }
      if (
        binding.appId !== dispatch.appId
        || binding.tenantId !== dispatch.tenantId
        || binding.personKey !== dispatch.requesterPersonKey
      ) {
        await this.suppressDmSend(params.deliveryKey, 'Private DM binding tenant, app, or person no longer matches')
        return { decision: 'deny', reason: 'Private DM binding tenant, app, or person no longer matches' }
      }
      if (!binding.allowedTargets.includes(dispatch.targetKey)) {
        await this.suppressDmSend(params.deliveryKey, `Private DM binding no longer authorizes target '${dispatch.targetKey}'`)
        return { decision: 'deny', reason: `Private DM binding no longer authorizes target '${dispatch.targetKey}'` }
      }
      if (this.isObservedGroupChat(binding.dmChatId)) {
        await this.suppressDmSend(params.deliveryKey, 'Pinned private DM destination is an observed group chat')
        return { decision: 'deny', reason: 'Pinned private DM destination is an observed group chat' }
      }
      if (
        dispatch.pinnedDmChatId === null
        || dispatch.pinnedBindingRevision === null
        || binding.dmChatId !== dispatch.pinnedDmChatId
        || binding.revision !== dispatch.pinnedBindingRevision
      ) {
        await this.suppressDmSend(params.deliveryKey, 'Private DM binding changed or became stale before delivery')
        return { decision: 'deny', reason: 'Private DM binding changed or became stale before delivery' }
      }

      return {
        decision: 'allow',
        destinationChatId: binding.dmChatId,
        destinationKind: 'requester_dm',
        dispatchTarget: dispatch.target,
        groupNoticeText: dispatch.groupNoticeStatus === 'pending' ? formatBoundedGroupStatus(dispatch) : null,
        reason: null,
      }
    })
  }

  /**
   * Durably record the transport outcome for a private DM result send or bounded group status notice.
   * A `'lost'` outcome transitions the slot to `'unknown'`, holding it without auto-replay.
   *
   * @param deliveryKey - Canonical ingress delivery key.
   * @param params - Which slot settled (`dm_result` vs `group_notice`), outcome, and message ID.
   * @returns Resulting send status for that slot.
   */
  settleSend(deliveryKey: string, params: {
    readonly purpose: 'dm_result' | 'group_notice'
    readonly outcome: 'confirmed' | 'lost'
    readonly messageId: string | null
  }): Promise<'sent' | 'unknown' | 'suppressed' | 'pending' | 'none'> {
    return this.enqueue(async () => {
      const dispatch = this.dispatches.get(deliveryKey)
      if (!dispatch) return 'none'
      const nextStatus = params.outcome === 'lost' ? 'unknown' : 'sent'
      const stamp = this.now().toISOString()

      if (dispatch.mode === 'group_notice_only' || params.purpose === 'group_notice') {
        if (dispatch.groupNoticeStatus === 'sent' || dispatch.groupNoticeStatus === 'unknown' || dispatch.groupNoticeStatus === 'suppressed') {
          return dispatch.groupNoticeStatus
        }
        const updated = await this.dispatches.update(deliveryKey, current => ({
          ...current,
          groupNoticeStatus: nextStatus,
          groupNoticeMessageId: params.outcome === 'confirmed' ? params.messageId : current.groupNoticeMessageId,
          reason: params.outcome === 'lost' ? 'Group notice send confirmation was lost' : current.reason,
          updatedAt: stamp,
        }))
        return updated.groupNoticeStatus
      }

      if (dispatch.dmSendStatus === 'sent' || dispatch.dmSendStatus === 'unknown' || dispatch.dmSendStatus === 'suppressed') {
        return dispatch.dmSendStatus
      }
      const updated = await this.dispatches.update(deliveryKey, current => ({
        ...current,
        dmSendStatus: nextStatus,
        dmMessageId: params.outcome === 'confirmed' ? params.messageId : current.dmMessageId,
        groupNoticeStatus: params.outcome === 'lost' && current.groupNoticeStatus === 'pending'
          ? 'suppressed'
          : current.groupNoticeStatus,
        reason: params.outcome === 'lost' ? 'Private DM send confirmation was lost' : current.reason,
        updatedAt: stamp,
      }))
      return updated.dmSendStatus
    })
  }

  private async suppressDmSend(deliveryKey: string, reason: string): Promise<void> {
    await this.dispatches.update(deliveryKey, current => ({
      ...current,
      dmSendStatus: current.dmSendStatus === 'sent' || current.dmSendStatus === 'unknown' ? current.dmSendStatus : 'suppressed',
      groupNoticeStatus: current.groupNoticeStatus === 'pending' ? 'suppressed' : current.groupNoticeStatus,
      reason,
      updatedAt: this.now().toISOString(),
    }))
  }

  private async suppressGroupNotice(deliveryKey: string, reason: string): Promise<void> {
    await this.dispatches.update(deliveryKey, current => ({
      ...current,
      groupNoticeStatus: current.groupNoticeStatus === 'sent' || current.groupNoticeStatus === 'unknown'
        ? current.groupNoticeStatus
        : 'suppressed',
      reason,
      updatedAt: this.now().toISOString(),
    }))
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.chain.then(operation, operation)
    this.chain = run.then(() => undefined, () => undefined)
    return run
  }
}
