/**
 * Tenant-runtime Stage 3 widened text publication service.
 * Bridges the reviewed `ManagerTextPublicationWorkflow`, `TextPublicationStorage`,
 * and `buildPublicationApprovalCard` modules to `TaskAuthority`, `TeamExecution`,
 * and live Feishu membership / private-DM observations supplied over Unix-socket IPC.
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu/publication-runtime
 */

import { z } from 'zod'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import { parseIngressDeliveryKey } from './delivery-identity.ts'
import { sanitizeOutboundText } from './feishu-normalizer.ts'
import { assessGroupAudience, composeGroupAudience, type GroupMembershipObservation } from './group-audience.ts'
import {
  identifierFamilies,
  personKey as formatPersonKey,
  TaskAdmissionError,
  type VerifiedPerson as RoutePerson,
} from './person-identity.ts'
import { readSnapshotManifest } from './project-publication.ts'
import {
  buildPublicationApprovalCard,
  FEISHU_CARD_ELEMENT_TEXT_CEILING,
  FEISHU_CARD_MAX_BYTES_CEILING,
} from './publication-card.ts'
import { evaluateLivePublicationAuthorization } from './publication-policy.ts'
import {
  parseStage3Command,
  type ActiveDmBinding,
  type PublicationAction,
  type PublicationActionResult,
} from './publication-protocol.ts'
import { PublicationStorageError, TextPublicationStorage, textPublicationDomainSpec } from './publication-storage.ts'
import {
  createVerifiedPerson,
  encodePublicationPersonKey,
  hashSummaryText,
  parseProjectCode,
  parsePublicationId,
  parsePublicationPersonId,
  parsePublicationTaskId,
  parseResultVersion,
  parseSnapshotVersion,
  type DestinationMember,
  type LiveTaskPublicationSnapshot,
  type ManagerApprovalCallback,
  type PublicationAudienceResolver,
  type PublicationDestination,
  type PublicationGrantDirectory,
  type PublicationSourceReadabilityChecker,
  type PublicationTaskReader,
  type TextPublicationRecord,
  type VerifiedPerson,
} from './publication-types.ts'
import { ManagerTextPublicationWorkflow } from './publication-workflow.ts'
import type { BoundFeishuGroupRoute, CloudDeploymentStore, DeploymentRevisionRecord } from './cloud-deployment-store.ts'
import type { PrivateDmBindingAuthority } from './dm-binding-authority.ts'
import type { TenantReceiptStorage } from './storage.ts'
import type { TaskAuthority } from './task-authority.ts'
import type { TeamExecution } from './team-execution.ts'
import {
  parseFeishuAppId,
  parseFeishuChatId,
  parseFeishuSenderId,
  parseFeishuTenantId,
  type FeishuAppId,
  type FeishuTenantId,
  type TargetTenantId,
} from './types.ts'

const managerConfigSchema = z.object({
  personId: z.string().min(1),
  provider: z.literal('feishu'),
  appId: z.string().min(1),
  tenantId: z.string().min(1),
  family: z.enum(identifierFamilies),
  value: z.string().min(1),
  displayName: z.string().min(1).optional(),
}).strict()

const destinationConfigSchema = z.object({
  chatId: z.string().min(1),
  chatKind: z.enum(['group', 'dm']),
  label: z.string().min(1).optional(),
  sourceReadable: z.boolean().default(false),
}).strict()

/** Opt-in Stage 3 widened text publication deployment configuration for `im-runtime`. */
export const runtimePublicationConfigSchema = z.object({
  managers: z.array(managerConfigSchema).min(1),
  managerDmChats: z.array(z.object({
    personKey: z.string().min(1),
    chatId: z.string().min(1),
  }).strict()).min(1),
  destinations: z.array(destinationConfigSchema).min(1),
  ownBotSenderId: z.string().min(1),
  audienceMaxAgeMs: z.number().int().positive().max(2_147_483_647).default(60_000),
  maxRecords: z.number().int().positive().default(64),
  maxPendingApprovals: z.number().int().positive().default(16),
  approvalTtlMs: z.number().int().positive().default(300_000),
  maxSummaryBytes: z.number().int().positive().default(8192),
  maxSendAttempts: z.number().int().positive().default(3),
  maxAuditEntries: z.number().int().positive().default(32),
  locale: z.enum(['en', 'zh']).default('zh'),
  maxCardBytes: z.number().int().positive().max(FEISHU_CARD_MAX_BYTES_CEILING).default(20_000),
  maxElementTextChars: z.number().int().positive().max(FEISHU_CARD_ELEMENT_TEXT_CEILING).default(8_000),
}).strict()

/** Raw opt-in Stage 3 runtime publication settings before default resolution. */
export type RuntimePublicationRawConfig = z.input<typeof runtimePublicationConfigSchema>

/** Resolved opt-in Stage 3 runtime publication settings. */
export type RuntimePublicationConfig = z.output<typeof runtimePublicationConfigSchema>

/** Dependencies wiring `RuntimePublicationService` into `im-runtime`. */
export interface RuntimePublicationServiceDeps {
  readonly tenantId: TargetTenantId
  readonly domain: Domain<typeof textPublicationDomainSpec>
  readonly config?: RuntimePublicationConfig | undefined
  readonly tasks?: TaskAuthority | undefined
  readonly teams?: TeamExecution | undefined
  readonly cloudDeployment?: CloudDeploymentStore | undefined
  readonly receipts?: TenantReceiptStorage | undefined
  readonly dmBindingAuthority?: PrivateDmBindingAuthority | undefined
  readonly now?: (() => number) | undefined
}

interface PublicationLimits {
  readonly audienceMaxAgeMs: number
  readonly maxRecords: number
  readonly maxPendingApprovals: number
  readonly approvalTtlMs: number
  readonly maxSummaryBytes: number
  readonly maxSendAttempts: number
  readonly maxAuditEntries: number
  readonly locale: 'en' | 'zh'
  readonly maxCardBytes: number
  readonly maxElementTextChars: number
}

const DEFAULT_PUBLICATION_LIMITS: PublicationLimits = {
  audienceMaxAgeMs: 60_000,
  maxRecords: 64,
  maxPendingApprovals: 16,
  approvalTtlMs: 300_000,
  maxSummaryBytes: 8192,
  maxSendAttempts: 3,
  maxAuditEntries: 32,
  locale: 'zh',
  maxCardBytes: 20_000,
  maxElementTextChars: 8_000,
}

interface ScopedIngressContext {
  readonly destinationAudience?: GroupMembershipObservation | undefined
  readonly activeDmBindings: readonly ActiveDmBinding[]
}

const cardToastCopy = {
  en: {
    approved: 'Approval recorded and queued for verified send.',
    rejected: 'Publication request rejected.',
    denied: 'This publication approval action is unavailable or unauthorized.',
  },
  zh: {
    approved: '已批准此确切版本并进入发送前校验队列。',
    rejected: '已拒绝此次扩大范围发布请求。',
    denied: '该发布审批操作已失效、被篡改或无权限。',
  },
} as const

function parseMemberKey(
  raw: string,
  expectedAppId: FeishuAppId,
  expectedTenantId: FeishuTenantId,
  ownBotSenderId: string,
): DestinationMember {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (
      Array.isArray(parsed)
      && parsed.length === 5
      && parsed.every((item): item is string => typeof item === 'string' && item.trim() !== '')
    ) {
      const [provider, appId, tenantId, family, value] = parsed
      if (
        provider === 'feishu'
        && appId === expectedAppId
        && tenantId === expectedTenantId
        && (family === 'open_id' || family === 'user_id' || family === 'union_id')
        && value !== undefined
      ) {
        return {
          kind: value === ownBotSenderId && family === 'open_id' ? 'bot' : 'user',
          provider: 'feishu',
          appId: parseFeishuAppId(appId),
          tenantId: parseFeishuTenantId(tenantId),
          senderFamily: family,
          senderId: parseFeishuSenderId(value),
        }
      }
    }
  } catch (_error) {
    // Malformed member keys become fail-closed unknown members below.
  }
  return {
    kind: 'unknown',
    provider: 'feishu',
    appId: expectedAppId,
    tenantId: expectedTenantId,
    senderFamily: 'open_id',
    senderId: parseFeishuSenderId(raw.trim() === '' ? 'unknown' : raw),
  }
}

/**
 * Runtime-owned Stage 3 widened text publication coordinator.
 * Runs all operations serially with live grant, task, audience, source, and private-DM
 * rechecks on top of durable `TextPublicationStorage` and `ManagerTextPublicationWorkflow`.
 */
export class RuntimePublicationService {
  private readonly config: RuntimePublicationConfig | undefined
  private readonly limits: PublicationLimits
  private readonly tenantId: TargetTenantId
  private readonly storage: TextPublicationStorage
  private readonly workflow: ManagerTextPublicationWorkflow
  private readonly tasks: TaskAuthority | undefined
  private readonly teams: TeamExecution | undefined
  private readonly cloudDeployment: CloudDeploymentStore | undefined
  private readonly receipts: TenantReceiptStorage | undefined
  private readonly dmBindingAuthority: PrivateDmBindingAuthority | undefined
  private readonly now: () => number
  private readonly managersByKey = new Map<string, VerifiedPerson>()
  private readonly managerDmByKey = new Map<string, string>()
  private readonly destinationsByChat = new Map<string, {
    readonly destination: PublicationDestination
    readonly sourceReadable: boolean
  }>()
  private readonly revokedIngressPersons = new Set<string>()
  private readonly authorizedCommandDeliveries = new Set<string>()
  private activeContext: ScopedIngressContext = { activeDmBindings: [] }
  private operationChain: Promise<unknown> = Promise.resolve()

  /**
   * @param deps - Runtime tenant identity, open storage domain, optional static config, task/team/cloud authorities, and clock.
   */
  constructor(deps: RuntimePublicationServiceDeps) {
    const parsedConfig = deps.config !== undefined ? runtimePublicationConfigSchema.parse(deps.config) : undefined
    if (parsedConfig !== undefined && (deps.tasks === undefined || deps.teams === undefined)) {
      throw new Error('Static Stage 3 publication config requires both tasks and teams authorities')
    }
    if (parsedConfig === undefined && (deps.cloudDeployment === undefined || deps.receipts === undefined)) {
      throw new Error('RuntimePublicationService requires either static publication config or cloudDeployment + receipts')
    }
    this.config = parsedConfig
    this.limits = parsedConfig ?? DEFAULT_PUBLICATION_LIMITS
    this.tenantId = deps.tenantId
    this.tasks = deps.tasks
    this.teams = deps.teams
    this.cloudDeployment = deps.cloudDeployment
    this.receipts = deps.receipts
    this.dmBindingAuthority = deps.dmBindingAuthority
    this.now = deps.now ?? Date.now
    this.storage = new TextPublicationStorage(deps.domain, {
      maxRecords: this.limits.maxRecords,
      maxPendingApprovals: this.limits.maxPendingApprovals,
      approvalTtlMs: this.limits.approvalTtlMs,
      maxSummaryBytes: this.limits.maxSummaryBytes,
      maxSendAttempts: this.limits.maxSendAttempts,
      maxAuditEntries: this.limits.maxAuditEntries,
    })

    if (parsedConfig !== undefined) {
      for (const entry of parsedConfig.managers) {
        const person = createVerifiedPerson({
          personId: parsePublicationPersonId(entry.personId),
          provider: 'feishu',
          appId: parseFeishuAppId(entry.appId),
          tenantId: parseFeishuTenantId(entry.tenantId),
          senderFamily: entry.family,
          senderId: parseFeishuSenderId(entry.value),
          ...(entry.displayName !== undefined ? { displayName: entry.displayName } : {}),
        })
        this.managersByKey.set(person.personKey, person)
      }
      for (const dm of parsedConfig.managerDmChats) {
        this.managerDmByKey.set(dm.personKey, dm.chatId)
      }
      for (const dest of parsedConfig.destinations) {
        this.destinationsByChat.set(dest.chatId, {
          destination: {
            chatId: parseFeishuChatId(dest.chatId),
            chatKind: dest.chatKind,
            ...(dest.label !== undefined ? { label: dest.label } : {}),
          },
          sourceReadable: dest.sourceReadable,
        })
      }
    }

    const grants = this.createGrantDirectory()
    const taskReader = this.createTaskReader()
    const audienceResolver = this.createAudienceResolver()
    const sourceChecker = this.createSourceChecker()

    this.workflow = new ManagerTextPublicationWorkflow({
      storage: this.storage,
      grants,
      tasks: taskReader,
      audience: audienceResolver,
      sources: sourceChecker,
      sender: {
        // Outbound HTTP dispatch is owned by tool-free im-ingress via two-phase claim_dispatch/settle_dispatch.
        sendText: () => Promise.resolve({
          kind: 'definite_failure',
          retryable: false,
          error: 'Direct runtime sendText is disabled; dispatch must use ingress two-phase claim/settle',
        }),
      },
      now: this.now,
    })
  }

  /**
   * Check whether a canonical person key was revoked via ingress operator-binding revocation cascade.
   *
   * @param personKey - Canonical Feishu 5-tuple person key.
   * @returns True when revoked.
   */
  isPersonRevoked(personKey: string): boolean {
    return this.revokedIngressPersons.has(personKey)
  }

  /**
   * Reconcile crash-interrupted `in_flight` publications and approval prompts on startup
   * without auto-replaying uncertain sends.
   *
   * @returns Reconciled publication records.
   */
  reconcileStartup(): Promise<readonly TextPublicationRecord[]> {
    return this.serialized(() => this.workflow.reconcileStartup())
  }

  /**
   * Inspect stored Stage 3 publications (read-only snapshot for tests and diagnostics).
   *
   * @returns All stored publication records.
   */
  listPublications(): readonly TextPublicationRecord[] {
    return this.storage.list()
  }

  /**
   * Authorize an ingress outbox reply for a Stage 3 host command (`sessionId === null`)
   * after rechecking live sender grants and group audience when applicable.
   *
   * @param deliveryKey - Canonical ingress delivery key.
   * @param groupAudience - Optional fresh group membership observation for group-originated commands.
   * @returns Allow/deny decision, or null when the delivery is not a Stage 3 command.
   */
  async authorizeCommandReply(
    deliveryKey: string,
    groupAudience?: GroupMembershipObservation,
  ): Promise<{ readonly decision: 'allow' | 'deny'; readonly reason: string | null } | null> {
    if (!this.authorizedCommandDeliveries.has(deliveryKey)) return null
    const identity = parseIngressDeliveryKey(deliveryKey)
    if (identity.provider !== 'feishu') return { decision: 'deny', reason: 'Unsupported command provider' }
    const senderFamily = identity.senderFamily ?? this.tasks?.route.person.family ?? 'open_id'
    const senderValue = identity.senderIds?.[senderFamily] ?? identity.senderId
    const personKeyStr = formatPersonKey({
      provider: 'feishu',
      appId: identity.appId,
      tenantId: identity.tenantId,
      family: senderFamily,
      value: senderValue,
    })
    if (this.revokedIngressPersons.has(personKeyStr)) {
      return { decision: 'deny', reason: 'Sender operator binding was revoked' }
    }
    if (this.tasks !== undefined && this.teams !== undefined
      && identity.appId === this.tasks.route.person.appId
      && identity.tenantId === this.tasks.route.person.tenantId) {
      const route = this.tasks.route
      const routeValue = identity.senderIds?.[route.person.family] ?? identity.senderId
      const person: RoutePerson = {
        provider: 'feishu',
        appId: identity.appId,
        tenantId: identity.tenantId,
        family: route.person.family,
        value: routeValue,
      }
      if (this.tasks.roleInProject(person) === 'absent') {
        return { decision: 'deny', reason: 'Project grant is not current' }
      }
      if (identity.chatType === 'group') {
        const access = await this.teams.assessGroup(groupAudience)
        if (!access.ok) return { decision: 'deny', reason: access.reason }
      }
      return { decision: 'allow', reason: null }
    }
    if (this.cloudDeployment !== undefined) {
      const activeRev = this.cloudDeployment.currentActiveRevision()
      if (!activeRev.ingressEnabled) {
        return { decision: 'deny', reason: 'Cloud ingress admission is currently disabled' }
      }
      const routes = this.cloudDeployment.listBoundGroupRoutes().filter(
        r => r.enabled
          && r.disabledAt === null
          && r.projectCode === activeRev.projectCode
          && r.appId === identity.appId
          && r.feishuTenantId === identity.tenantId,
      )
      const matchingRoute = identity.chatType === 'group'
        ? routes.find(r => r.chatId === identity.chatId)
        : (routes[0] ?? this.cloudDeployment.activeBoundGroupRoute(activeRev.projectCode) ?? undefined)
      if (!matchingRoute) {
        return { decision: 'deny', reason: 'No active bound group route authorizes this publication command' }
      }
      const allowed = this.isPersonAuthorizedForCloud({
        provider: 'feishu',
        appId: identity.appId,
        tenantId: identity.tenantId,
        senderFamily,
        senderId: senderValue,
      }, matchingRoute, activeRev)
      if (!allowed) {
        return { decision: 'deny', reason: 'Sender is not authorized by active cloud deployment route' }
      }
      if (identity.chatType === 'group') {
        const grantKeys = this.cloudGrantKeysFor(matchingRoute, activeRev)
        const access = assessGroupAudience(
          composeGroupAudience(groupAudience, matchingRoute.groupReadable),
          grantKeys,
          this.now(),
          this.limits.audienceMaxAgeMs,
        )
        if (!access.ok) return { decision: 'deny', reason: access.reason }
      }
      return { decision: 'allow', reason: null }
    }
    return { decision: 'deny', reason: 'Publication authority is unavailable' }
  }

  /**
   * Reconcile any un-sent publication records against the newly active cloud deployment revision,
   * immediately suppressing pending approvals or queued deliveries whose route, requester, or manager
   * is no longer authorized by the active revision.
   *
   * @returns Number of publications suppressed during active-revision reconciliation.
   */
  reconcileActiveCloudRevision(): Promise<number> {
    return this.serialized(async () => {
      if (!this.cloudDeployment) return 0
      const grants = this.createGrantDirectory()
      const nowMs = this.now()
      let suppressed = 0
      for (const candidate of this.storage.list()) {
        if (
          candidate.state !== 'pending_approval'
          && candidate.state !== 'approved_queued'
          && candidate.state !== 'retry_pending'
        ) {
          continue
        }
        if (this.tasks !== undefined && this.destinationsByChat.has(candidate.destination.chatId)) {
          continue
        }
        const didSuppress = await this.workflow.runExclusive(candidate.publicationId, async () => {
          const current = this.storage.get(candidate.publicationId)
          if (
            !current
            || (current.state !== 'pending_approval'
              && current.state !== 'approved_queued'
              && current.state !== 'retry_pending')
          ) {
            return false
          }
          const destActive = await grants.isDestinationActive({
            appId: current.appId,
            tenantId: current.tenantId,
            projectCode: current.projectCode,
            destination: current.destination,
          })
          if (!destActive) {
            await this.storage.suppress(current.publicationId, {
              code: 'destination_not_allowed',
              reason: 'Destination route is no longer active under the current cloud revision',
              actorPersonKey: null,
              nowMs,
            })
            return true
          }
          const requesterAllowed = await grants.canRequestPublication({
            requester: current.requester,
            projectCode: current.projectCode,
            taskId: current.taskId,
            destination: current.destination,
          })
          if (!requesterAllowed) {
            await this.storage.suppress(current.publicationId, {
              code: 'requester_revoked',
              reason: 'Requester is no longer authorized under the current cloud revision',
              actorPersonKey: null,
              nowMs,
            })
            return true
          }
          const managerAllowed = await grants.hasManagerPublicationGrant({
            manager: current.designatedManager,
            projectCode: current.projectCode,
            destination: current.destination,
          })
          if (!managerAllowed) {
            await this.storage.suppress(current.publicationId, {
              code: 'manager_revoked',
              reason: 'Designated approver is no longer authorized under the current cloud revision',
              actorPersonKey: null,
              nowMs,
            })
            return true
          }
          return false
        })
        if (didSuppress) suppressed++
      }
      return suppressed
    })
  }

  /**
   * Handle one validated Stage 3 `publication_action` IPC request serially.
   *
   * @param action - Validated Stage 3 IPC action.
   * @returns Discriminated action result.
   */
  handleAction(action: PublicationAction): Promise<PublicationActionResult> {
    return this.serialized(async () => {
      switch (action.op) {
        case 'request':
          return this.handleRequest(action)
        case 'poll_and_claim_prompt':
          return this.handlePollAndClaimPrompt(action.activeDmBindings)
        case 'settle_prompt':
          return this.handleSettlePrompt(action)
        case 'card_decision':
          return this.handleCardDecision(action)
        case 'list_ready_dispatches':
          return this.handleListReadyDispatches()
        case 'claim_dispatch':
          return this.handleClaimDispatch(action)
        case 'settle_dispatch':
          return this.handleSettleDispatch(action)
        case 'reconcile_startup': {
          const reconciled = await this.workflow.reconcileStartup()
          return { op: 'reconcile_startup', reconciledCount: reconciled.length }
        }
        case 'suppress_for_revoked_person':
          return this.handleSuppressForRevokedPerson(action.personKey, action.reason)
        case 'revoke_participant':
          return this.handleRevokeParticipant(action)
        case 'enroll_participant':
          return this.handleEnrollParticipant(action)
        case 'list_grants':
          return this.handleListGrants(action)
        case 'reconcile_uncertain':
          return this.handleReconcileUncertain(action)
        /* v8 ignore next 2 -- closed-union exhaustiveness guard */
        default:
          return assertNever(action, 'PublicationAction.op')
      }
    })
  }

  private async handleRequest(
    action: Extract<PublicationAction, { op: 'request' }>,
  ): Promise<Extract<PublicationActionResult, { op: 'request' }>> {
    this.authorizedCommandDeliveries.add(action.deliveryKey)
    const command = parseStage3Command(action.text)
    if (!command || (command.kind !== 'publish' && command.kind !== 'publish_file')) {
      return {
        op: 'request',
        status: 'rejected',
        code: 'summary_invalid',
        replyText: '发布命令格式无效，请使用 im-op:publish <taskId> <destinationChatId>。',
      }
    }

    const requester = this.resolvePersonFromDelivery(action.deliveryKey)
    if (!requester) {
      return {
        op: 'request',
        status: 'rejected',
        code: 'requester_not_authorized',
        replyText: '无法验证发起人身份，已拒绝扩大范围发布请求。',
      }
    }

    if (command.kind === 'publish_file') {
      return {
        op: 'request',
        status: 'rejected',
        code: 'file_recipient_access_unverified',
        replyText: '文件扩大范围发布需要单独的逐收件人访问校验，当前版本已默认拒绝（file_recipient_access_unverified）。',
      }
    }

    if (command.taskId.trim() === '' || command.destinationChatId.trim() === '') {
      return {
        op: 'request',
        status: 'rejected',
        code: 'summary_invalid',
        replyText: '缺少任务编号或目标群 chatId，请使用 im-op:publish <taskId> <destinationChatId>。',
      }
    }

    const staticDestEntry = this.destinationsByChat.get(command.destinationChatId)
    const cloudRoute = staticDestEntry === undefined
      ? this.findActiveCloudRoute(command.destinationChatId)
      : undefined
    const destEntry = staticDestEntry ?? (cloudRoute !== undefined
      ? {
        destination: {
          chatId: parseFeishuChatId(cloudRoute.chatId),
          chatKind: 'group' as const,
        },
        sourceReadable: cloudRoute.groupReadable,
      }
      : undefined)
    if (!destEntry) {
      return {
        op: 'request',
        status: 'rejected',
        code: 'destination_not_allowed',
        replyText: `目标会话 ${command.destinationChatId} 未在允许的扩大发布目标名单中，已拒绝。`,
      }
    }

    const manager = staticDestEntry !== undefined
      ? this.selectDesignatedManager(command.managerSenderId)
      : (cloudRoute !== undefined ? this.selectCloudDesignatedManager(cloudRoute, command.managerSenderId) : undefined)
    if (!manager) {
      return {
        op: 'request',
        status: 'rejected',
        code: 'approver_lacks_manager_grant',
        replyText: '无法唯一确定已授权的审批管理员，请指定已配置的管理员标识。',
      }
    }

    const managerDmChatId = staticDestEntry !== undefined
      ? this.managerDmByKey.get(manager.personKey)
      : this.resolveCloudManagerDmChat(manager, action.activeDmBindings)
    if (!managerDmChatId) {
      return {
        op: 'request',
        status: 'rejected',
        code: 'approval_channel_unauthorized',
        replyText: '审批管理员尚未绑定可验证的私聊会话，已拒绝发送审批卡片。',
      }
    }

    const liveTask = await this.readCompletedTaskSnapshot(command.taskId)
    if (!liveTask) {
      return {
        op: 'request',
        status: 'rejected',
        code: 'task_unavailable',
        replyText: `任务 ${command.taskId} 不存在、未完成，或不属于可发布群任务。`,
      }
    }

    const requestAppId = staticDestEntry !== undefined && this.tasks !== undefined
      ? parseFeishuAppId(this.tasks.route.person.appId)
      : (cloudRoute !== undefined ? parseFeishuAppId(cloudRoute.appId) : requester.appId)
    const requestTenantId = staticDestEntry !== undefined && this.tasks !== undefined
      ? parseFeishuTenantId(this.tasks.route.person.tenantId)
      : (cloudRoute?.feishuTenantId !== undefined ? parseFeishuTenantId(cloudRoute.feishuTenantId) : requester.tenantId)
    const requestProjectCode = staticDestEntry !== undefined && this.tasks !== undefined
      ? parseProjectCode(this.tasks.route.projectCode)
      : (cloudRoute !== undefined ? parseProjectCode(cloudRoute.projectCode) : liveTask.projectCode)

    const result = await this.withContext({
      destinationAudience: action.destinationAudience,
      activeDmBindings: action.activeDmBindings,
    }, () => this.workflow.requestPublication({
      provider: 'feishu',
      appId: requestAppId,
      tenantId: requestTenantId,
      targetTenantId: this.tenantId,
      projectCode: requestProjectCode,
      taskId: liveTask.taskId,
      resultVersion: liveTask.resultVersion,
      sourceSnapshotVersion: liveTask.sourceSnapshotVersion,
      sourceRefs: liveTask.sourceRefs,
      content: { kind: 'text_summary', text: liveTask.summaryText },
      destination: destEntry.destination,
      requester,
      designatedManager: manager,
      approvalChannel: {
        chatId: parseFeishuChatId(managerDmChatId),
        chatKind: 'dm',
      },
    }))

    if (!result.ok) {
      return {
        op: 'request',
        status: 'rejected',
        code: result.code,
        replyText: `扩大范围发布请求已被拒绝（${result.code}）：${result.reason}`,
      }
    }

    return {
      op: 'request',
      status: 'pending_approval',
      publicationId: result.record.publicationId,
      approvalId: result.record.approvalId,
      deduplicated: result.deduplicated,
      replyText: result.deduplicated
        ? `该版本的扩大范围发布审批已在等待管理员确认（approvalId: ${result.record.approvalId}）。`
        : `已提交扩大范围文本发布审批（publicationId: ${result.record.publicationId}, approvalId: ${result.record.approvalId}），将向管理员私聊发送确切版本审批卡。`,
    }
  }

  private async handlePollAndClaimPrompt(
    activeDmBindings: readonly ActiveDmBinding[],
  ): Promise<Extract<PublicationActionResult, { op: 'poll_and_claim_prompt' }>> {
    return this.withContext({ activeDmBindings }, async () => {
      const nowMs = this.now()
      for (const candidate of this.storage.list()) {
        if (candidate.state !== 'pending_approval') continue
        const promptState = candidate.approvalChannel.promptState
        if (promptState !== 'pending' && promptState !== 'retry_pending') continue

        const claimed = await this.workflow.runExclusive(candidate.publicationId, async () => {
          const current = this.storage.get(candidate.publicationId)
          if (!current || current.state !== 'pending_approval') return null
          if (current.approvalChannel.promptState !== 'pending' && current.approvalChannel.promptState !== 'retry_pending') {
            return null
          }
          if (nowMs >= current.expiresAt) {
            await this.storage.markExpired(current.publicationId, nowMs)
            return null
          }
          const isStaticNamespace = this.tasks !== undefined
            && this.destinationsByChat.has(current.destination.chatId)
            && current.appId === parseFeishuAppId(this.tasks.route.person.appId)
            && current.tenantId === parseFeishuTenantId(this.tasks.route.person.tenantId)
          const matchingCloudRoute = this.findActiveCloudRoute(current.destination.chatId)
          const isCloudNamespace = matchingCloudRoute !== undefined
            && current.appId === parseFeishuAppId(matchingCloudRoute.appId)
            && matchingCloudRoute.feishuTenantId !== undefined
            && current.tenantId === parseFeishuTenantId(matchingCloudRoute.feishuTenantId)
          if (!isStaticNamespace && !isCloudNamespace) {
            if (this.cloudDeployment !== undefined && !this.destinationsByChat.has(current.destination.chatId)) {
              await this.storage.suppress(current.publicationId, {
                code: 'destination_not_allowed',
                reason: 'Destination route is no longer active under the current cloud revision',
                actorPersonKey: null,
                nowMs,
              })
            }
            return null
          }
          if (isCloudNamespace) {
            const grants = this.createGrantDirectory()
            const requesterAllowed = await grants.canRequestPublication({
              requester: current.requester,
              projectCode: current.projectCode,
              taskId: current.taskId,
              destination: current.destination,
            })
            if (!requesterAllowed) {
              await this.storage.suppress(current.publicationId, {
                code: 'requester_revoked',
                reason: 'Requester is no longer authorized under the current cloud revision',
                actorPersonKey: null,
                nowMs,
              })
              return null
            }
          }
          const channelAuth = await this.workflow.verifyApprovalChannel(current)
          if (!channelAuth.ok) {
            if (channelAuth.suppress) {
              await this.storage.suppress(current.publicationId, {
                code: channelAuth.code,
                reason: channelAuth.reason,
                actorPersonKey: null,
                nowMs,
              })
            }
            return null
          }
          const built = buildPublicationApprovalCard(current, {
            locale: this.limits.locale,
            maxCardBytes: this.limits.maxCardBytes,
            maxElementTextChars: this.limits.maxElementTextChars,
          })
          if (!built.ok) return null
          try {
            const next = await this.storage.claimApprovalPromptSend(current.publicationId, nowMs)
            return {
              publicationId: next.publicationId,
              attempt: next.approvalChannel.promptAttempts,
              idempotencyKey: next.approvalChannel.promptIdempotencyKey,
              chatId: next.approvalChannel.chatId,
              card: { ...built.card },
            }
          } catch (error) {
            if (error instanceof PublicationStorageError) return null
            throw error
          }
        })
        if (claimed) return { op: 'poll_and_claim_prompt', claimed }
      }
      return { op: 'poll_and_claim_prompt', claimed: null }
    })
  }

  private async handleSettlePrompt(
    action: Extract<PublicationAction, { op: 'settle_prompt' }>,
  ): Promise<Extract<PublicationActionResult, { op: 'settle_prompt' }>> {
    const pubId = parsePublicationId(action.publicationId)
    return this.workflow.runExclusive(pubId, async () => {
      const nowMs = this.now()
      try {
        if (action.outcome === 'sent') {
          const cleanId = action.openMessageId?.trim() ?? ''
          if (cleanId === '') {
            const uncertain = await this.storage.recordApprovalPromptUncertain(
              pubId,
              action.attempt,
              'Card publisher succeeded without returning a non-empty open_message_id',
              nowMs,
            )
            return { op: 'settle_prompt', ok: false, promptState: uncertain.approvalChannel.promptState }
          }
          const bound = await this.workflow.bindApprovalPrompt({
            publicationId: pubId,
            openMessageId: cleanId,
            publishedAt: nowMs,
            expectedAttempt: action.attempt,
          })
          return { op: 'settle_prompt', ok: true, promptState: bound.approvalChannel.promptState }
        }
        if (action.outcome === 'definite_failure') {
          const settled = await this.storage.recordApprovalPromptDefiniteFailure(pubId, action.attempt, {
            retryable: action.retryable === true,
            error: action.error ?? 'Approval card send rejected by platform',
            nowMs,
          })
          return { op: 'settle_prompt', ok: true, promptState: settled.approvalChannel.promptState }
        }
        const uncertain = await this.storage.recordApprovalPromptUncertain(
          pubId,
          action.attempt,
          action.error ?? 'Approval card send outcome is uncertain',
          nowMs,
        )
        return { op: 'settle_prompt', ok: true, promptState: uncertain.approvalChannel.promptState }
      } catch (error) {
        if (error instanceof PublicationStorageError) {
          const latest = this.storage.get(pubId)
          return {
            op: 'settle_prompt',
            ok: false,
            promptState: latest?.approvalChannel.promptState ?? 'unknown',
          }
        }
        throw error
      }
    })
  }

  private async handleCardDecision(
    action: Extract<PublicationAction, { op: 'card_decision' }>,
  ): Promise<Extract<PublicationActionResult, { op: 'card_decision' }>> {
    const labels = cardToastCopy[this.limits.locale]
    const appId = parseFeishuAppId(action.appId)
    const tenantId = parseFeishuTenantId(action.tenantId)
    const senderId = parseFeishuSenderId(action.senderId)
    const key = encodePublicationPersonKey({
      provider: 'feishu',
      appId,
      tenantId,
      senderFamily: action.senderFamily,
      senderId,
    })
    const knownManager = this.managersByKey.get(key)
    const actor: VerifiedPerson = knownManager ?? createVerifiedPerson({
      personId: parsePublicationPersonId(`feishu:${action.senderFamily}:${action.senderId}`),
      provider: 'feishu',
      appId,
      tenantId,
      senderFamily: action.senderFamily,
      senderId,
    })

    const callback: ManagerApprovalCallback = {
      callbackEventId: action.callbackEventId,
      approvalId: action.actionValue.approvalId,
      provider: 'feishu',
      appId,
      tenantId,
      chatId: parseFeishuChatId(action.chatId),
      chatKind: action.chatKind,
      openMessageId: action.openMessageId,
      actor,
      decision: action.actionValue.decision,
      taskId: action.actionValue.taskId,
      resultVersion: action.actionValue.resultVersion,
      destination: {
        chatId: action.actionValue.destinationChatId,
        chatKind: action.actionValue.destinationChatKind,
      },
      summarySha256: action.actionValue.summarySha256,
      approvalBindingDigest: action.actionValue.approvalBindingDigest,
    }

    const decisionResult = await this.withContext({
      destinationAudience: action.destinationAudience,
      activeDmBindings: action.activeDmBindings,
    }, () => this.workflow.submitManagerDecision(callback))

    if (!decisionResult.ok) {
      return {
        op: 'card_decision',
        ok: false,
        code: decisionResult.code,
        reason: decisionResult.reason,
        ...(decisionResult.record ? { publicationId: decisionResult.record.publicationId } : {}),
        toast: labels.denied,
      }
    }
    return {
      op: 'card_decision',
      ok: true,
      decision: decisionResult.decision,
      publicationId: decisionResult.record.publicationId,
      toast: decisionResult.decision === 'approved' ? labels.approved : labels.rejected,
    }
  }

  private handleListReadyDispatches(): Extract<PublicationActionResult, { op: 'list_ready_dispatches' }> {
    const items = this.storage.list()
      .filter(record => record.state === 'approved_queued' || record.state === 'retry_pending')
      .map(record => ({
        publicationId: record.publicationId,
        destinationChatId: record.destination.chatId,
      }))
    return { op: 'list_ready_dispatches', items }
  }

  private async handleClaimDispatch(
    action: Extract<PublicationAction, { op: 'claim_dispatch' }>,
  ): Promise<Extract<PublicationActionResult, { op: 'claim_dispatch' }>> {
    const pubId = parsePublicationId(action.publicationId)
    return this.withContext({
      destinationAudience: action.destinationAudience,
      activeDmBindings: action.activeDmBindings,
    }, () => this.workflow.runExclusive(pubId, async () => {
      const current = this.storage.get(pubId)
      if (!current || (current.state !== 'approved_queued' && current.state !== 'retry_pending')) {
        return {
          op: 'claim_dispatch',
          decision: 'skip',
          publicationId: action.publicationId,
        }
      }

      const nowMs = this.now()
      const auth = await evaluateLivePublicationAuthorization({
        phase: 'send',
        provider: current.provider,
        appId: current.appId,
        tenantId: current.tenantId,
        targetTenantId: current.targetTenantId,
        projectCode: current.projectCode,
        taskId: current.taskId,
        resultVersion: current.resultVersion,
        sourceSnapshotVersion: current.sourceSnapshotVersion,
        sourceRefs: current.sourceRefs,
        summaryText: current.summaryText,
        summarySha256: current.summarySha256,
        destination: current.destination,
        requester: current.requester,
        designatedManager: current.designatedManager,
        grants: this.createGrantDirectory(),
        tasks: this.createTaskReader(),
        audience: this.createAudienceResolver(),
        sources: this.createSourceChecker(),
      })

      if (!auth.ok) {
        await this.storage.suppress(pubId, {
          code: auth.code,
          reason: auth.reason,
          actorPersonKey: null,
          nowMs,
        })
        return {
          op: 'claim_dispatch',
          decision: 'suppressed',
          publicationId: pubId,
          code: auth.code,
          reason: auth.reason,
        }
      }

      const claimed = await this.storage.claimForSend(pubId, nowMs)
      return {
        op: 'claim_dispatch',
        decision: 'send',
        publicationId: claimed.publicationId,
        attempt: claimed.attempts,
        idempotencyKey: claimed.idempotencyKey,
        chatId: claimed.destination.chatId,
        text: claimed.summaryText,
        summarySha256: claimed.summarySha256,
      }
    }))
  }

  private async handleSettleDispatch(
    action: Extract<PublicationAction, { op: 'settle_dispatch' }>,
  ): Promise<Extract<PublicationActionResult, { op: 'settle_dispatch' }>> {
    const pubId = parsePublicationId(action.publicationId)
    return this.workflow.runExclusive(pubId, async () => {
      const nowMs = this.now()
      try {
        if (action.outcome === 'sent') {
          const cleanId = action.platformMessageId?.trim() ?? ''
          if (cleanId === '') {
            const uncertain = await this.storage.recordUncertain(
              pubId,
              action.attempt,
              'Outbound sender reported sent without a non-empty platformMessageId',
              nowMs,
            )
            return { op: 'settle_dispatch', ok: false, state: uncertain.state }
          }
          const sent = await this.storage.recordSent(pubId, action.attempt, cleanId, nowMs)
          return { op: 'settle_dispatch', ok: true, state: sent.state }
        }
        if (action.outcome === 'definite_failure') {
          const settled = await this.storage.recordDefiniteFailure(pubId, action.attempt, {
            retryable: action.retryable === true,
            error: action.error ?? 'Outbound publication send rejected by platform',
            nowMs,
          })
          return { op: 'settle_dispatch', ok: true, state: settled.state }
        }
        const uncertain = await this.storage.recordUncertain(
          pubId,
          action.attempt,
          action.error ?? 'Outbound publication send outcome is uncertain',
          nowMs,
        )
        return { op: 'settle_dispatch', ok: true, state: uncertain.state }
      } catch (error) {
        if (error instanceof PublicationStorageError) {
          const latest = this.storage.get(pubId)
          return { op: 'settle_dispatch', ok: false, state: latest?.state ?? 'unknown' }
        }
        throw error
      }
    })
  }

  private async handleSuppressForRevokedPerson(
    revokedKey: string,
    reason: string,
  ): Promise<Extract<PublicationActionResult, { op: 'suppress_for_revoked_person' }>> {
    this.revokedIngressPersons.add(revokedKey)
    const count = await this.suppressActiveForPerson(revokedKey, reason, null)
    return { op: 'suppress_for_revoked_person', suppressedCount: count }
  }

  private async handleRevokeParticipant(
    action: Extract<PublicationAction, { op: 'revoke_participant' }>,
  ): Promise<Extract<PublicationActionResult, { op: 'revoke_participant' }>> {
    this.authorizedCommandDeliveries.add(action.deliveryKey)
    const identity = parseIngressDeliveryKey(action.deliveryKey)
    if (identity.chatType !== 'p2p') {
      return {
        op: 'revoke_participant',
        ok: false,
        code: 'owner_dm_required',
        suppressedCount: 0,
        replyText: '成员授权撤销必须在项目 owner 私聊中执行。',
      }
    }
    const actor = this.resolvePersonFromDelivery(action.deliveryKey)
    if (!actor) {
      return {
        op: 'revoke_participant',
        ok: false,
        code: 'actor_unverified',
        suppressedCount: 0,
        replyText: '无法验证撤销操作人身份，已拒绝撤销。',
      }
    }
    const actorRoute: RoutePerson = {
      provider: 'feishu',
      appId: actor.appId,
      tenantId: actor.tenantId,
      family: actor.senderFamily,
      value: actor.senderId,
    }
    if (!this.tasks || this.tasks.roleInProject(actorRoute) !== 'owner') {
      return {
        op: 'revoke_participant',
        ok: false,
        code: 'owner_required',
        suppressedCount: 0,
        replyText: '仅项目 owner 可执行成员授权撤销。',
      }
    }

    const targetKey = this.resolveTargetPersonKey(action.target)
    if (!targetKey) {
      return {
        op: 'revoke_participant',
        ok: false,
        code: 'target_invalid',
        suppressedCount: 0,
        replyText: `未找到可撤销的成员标识：${action.target}`,
      }
    }

    let removed: boolean
    try {
      removed = await this.tasks.revokeMemberKey(actorRoute, targetKey)
    } catch (error) {
      if (error instanceof TaskAdmissionError && error.code === 'sole-owner') {
        return {
          op: 'revoke_participant',
          ok: false,
          code: 'sole_owner_protected',
          suppressedCount: 0,
          replyText: '禁止撤销唯一项目 owner。',
        }
      }
      throw error
    }
    const suppressedCount = await this.suppressActiveForPerson(
      targetKey,
      `Project grant revoked by owner ${actor.personKey}`,
      actor.personKey,
    )
    return {
      op: 'revoke_participant',
      ok: removed,
      suppressedCount,
      replyText: removed
        ? `已撤销成员授权，并拦截 ${suppressedCount} 条待审批或待发送发布记录。`
        : `目标成员当前无有效项目授权（已检查并拦截 ${suppressedCount} 条记录）。`,
    }
  }

  private async handleEnrollParticipant(
    action: Extract<PublicationAction, { op: 'enroll_participant' }>,
  ): Promise<Extract<PublicationActionResult, { op: 'enroll_participant' }>> {
    this.authorizedCommandDeliveries.add(action.deliveryKey)
    const identity = parseIngressDeliveryKey(action.deliveryKey)
    if (identity.chatType !== 'p2p') {
      return {
        op: 'enroll_participant',
        ok: false,
        changed: false,
        restored: false,
        code: 'owner_dm_required',
        replyText: '成员授权登记与恢复必须在项目 owner 私聊中执行。',
      }
    }
    const actor = this.resolvePersonFromDelivery(action.deliveryKey)
    if (!actor) {
      return {
        op: 'enroll_participant',
        ok: false,
        changed: false,
        restored: false,
        code: 'actor_unverified',
        replyText: '无法验证操作人身份，已拒绝登记。',
      }
    }
    const actorRoute: RoutePerson = {
      provider: 'feishu',
      appId: actor.appId,
      tenantId: actor.tenantId,
      family: actor.senderFamily,
      value: actor.senderId,
    }
    if (!this.tasks || this.tasks.roleInProject(actorRoute) !== 'owner') {
      return {
        op: 'enroll_participant',
        ok: false,
        changed: false,
        restored: false,
        code: 'owner_required',
        replyText: '仅项目 owner 可执行成员登记或恢复授权。',
      }
    }

    const targetPerson = this.resolveTargetRoutePerson(action.target)
    if (!targetPerson) {
      return {
        op: 'enroll_participant',
        ok: false,
        changed: false,
        restored: false,
        code: 'target_invalid',
        replyText: `无法识别目标成员标识或不属于当前应用/租户：${action.target}`,
      }
    }

    const outcome = await this.tasks.enrollReader(actorRoute, targetPerson)
    const statusText = !outcome.changed
      ? '目标成员已在当前项目授权名单中，无需重复登记。'
      : outcome.restored
        ? `已恢复成员项目阅读授权（保留原会话，读取权限已生效）：${targetPerson.value}`
        : `已登记新成员项目阅读授权：${targetPerson.value}`
    return {
      op: 'enroll_participant',
      ok: true,
      changed: outcome.changed,
      restored: outcome.restored,
      personKey: outcome.personKey,
      replyText: statusText,
    }
  }

  private handleListGrants(
    action: Extract<PublicationAction, { op: 'list_grants' }>,
  ): Extract<PublicationActionResult, { op: 'list_grants' }> {
    this.authorizedCommandDeliveries.add(action.deliveryKey)
    const identity = parseIngressDeliveryKey(action.deliveryKey)
    if (identity.chatType !== 'p2p') {
      return {
        op: 'list_grants',
        ok: false,
        owners: [],
        readers: [],
        revokedReaders: [],
        replyText: '查看项目成员授权名单必须在项目 owner 私聊中执行。',
      }
    }
    const actor = this.resolvePersonFromDelivery(action.deliveryKey)
    if (!actor) {
      return {
        op: 'list_grants',
        ok: false,
        owners: [],
        readers: [],
        revokedReaders: [],
        replyText: '无法验证操作人身份，已拒绝查看。',
      }
    }
    const actorRoute: RoutePerson = {
      provider: 'feishu',
      appId: actor.appId,
      tenantId: actor.tenantId,
      family: actor.senderFamily,
      value: actor.senderId,
    }
    if (!this.tasks || this.tasks.roleInProject(actorRoute) !== 'owner') {
      return {
        op: 'list_grants',
        ok: false,
        owners: [],
        readers: [],
        revokedReaders: [],
        replyText: '仅项目 owner 可查看成员授权名单。',
      }
    }
    const snap = this.tasks.currentGrantSnapshot(actorRoute)
    return {
      op: 'list_grants',
      ok: true,
      owners: [...snap.owners],
      readers: [...snap.readers],
      revokedReaders: [...snap.revokedReaders],
      replyText: [
        `项目授权名单（${this.tasks.route.projectCode}）：`,
        `owner(${snap.owners.length}): ${snap.owners.join(', ') || '无'}`,
        `reader(${snap.readers.length}): ${snap.readers.join(', ') || '无'}`,
        `revoked(${snap.revokedReaders.length}): ${snap.revokedReaders.join(', ') || '无'}`,
      ].join('\n'),
    }
  }

  private async handleReconcileUncertain(
    action: Extract<PublicationAction, { op: 'reconcile_uncertain' }>,
  ): Promise<Extract<PublicationActionResult, { op: 'reconcile_uncertain' }>> {
    this.authorizedCommandDeliveries.add(action.deliveryKey)
    const actor = this.resolvePersonFromDelivery(action.deliveryKey)
    if (!actor) {
      return {
        op: 'reconcile_uncertain',
        ok: false,
        code: 'approver_lacks_manager_grant',
        replyText: '无法验证人工核实操作人身份，已拒绝结算。',
      }
    }

    const pubId = parsePublicationId(action.publicationId)
    return this.withContext({ activeDmBindings: action.activeDmBindings }, async () => {
      if (action.target === 'prompt') {
        const res = await this.workflow.reconcileUncertainApprovalPrompt({
          publicationId: pubId,
          outcome: action.outcome,
          settledBy: actor,
          reason: action.reason,
          ...(action.messageId !== undefined ? { openMessageId: action.messageId } : {}),
        })
        if (!res.ok) {
          return {
            op: 'reconcile_uncertain',
            ok: false,
            code: res.code,
            replyText: `审批卡不确定状态核实失败（${res.code}）：${res.reason}`,
          }
        }
        return {
          op: 'reconcile_uncertain',
          ok: true,
          replyText: `已完成审批卡核实（publicationId: ${pubId}, promptState: ${res.record.approvalChannel.promptState}, state: ${res.record.state}）。`,
        }
      }

      const res = await this.workflow.settleUncertainDelivery({
        publicationId: pubId,
        outcome: action.outcome,
        settledBy: actor,
        reason: action.reason,
        ...(action.messageId !== undefined ? { platformMessageId: action.messageId } : {}),
      })
      if (!res.ok) {
        return {
          op: 'reconcile_uncertain',
          ok: false,
          code: res.code,
          replyText: `发布投递不确定状态结算失败（${res.code}）：${res.reason}`,
        }
      }
      return {
        op: 'reconcile_uncertain',
        ok: true,
        replyText: `已完成发布投递结算（publicationId: ${pubId}, state: ${res.record.state}）。`,
      }
    })
  }

  private async suppressActiveForPerson(
    targetKey: string,
    reason: string,
    actorPersonKey: string | null,
  ): Promise<number> {
    let suppressedCount = 0
    for (const record of this.storage.list()) {
      if (
        record.state !== 'pending_approval'
        && record.state !== 'approved_queued'
        && record.state !== 'retry_pending'
      ) {
        continue
      }
      const touchesManager = record.designatedManager.personKey === targetKey
      const touchesRequester = record.requester.personKey === targetKey
      if (!touchesManager && !touchesRequester) continue
      await this.workflow.revokeAndSuppress({
        publicationId: record.publicationId,
        code: touchesManager ? 'manager_revoked' : 'requester_revoked',
        reason,
        actorPersonKey,
      })
      suppressedCount += 1
    }
    return suppressedCount
  }

  private resolveTargetPersonKey(target: string): string | undefined {
    const person = this.resolveTargetRoutePerson(target)
    return person ? formatPersonKey(person) : undefined
  }

  private resolveTargetRoutePerson(target: string): RoutePerson | undefined {
    const trimmed = target.trim()
    if (trimmed === '' || !this.tasks) return undefined
    const routePerson = this.tasks.route.person
    if (trimmed.startsWith('[')) {
      let parsed: unknown
      try {
        parsed = JSON.parse(trimmed)
      } catch (_parseError) {
        return undefined
      }
      const tuple = z.tuple([
        z.literal('feishu'),
        z.string().min(1),
        z.string().min(1),
        z.enum(identifierFamilies),
        z.string().min(1),
      ]).safeParse(parsed)
      if (!tuple.success) return undefined
      const [provider, appId, tenantId, family, value] = tuple.data
      if (appId !== routePerson.appId || tenantId !== routePerson.tenantId) return undefined
      return { provider, appId, tenantId, family, value }
    }
    return {
      provider: 'feishu',
      appId: routePerson.appId,
      tenantId: routePerson.tenantId,
      family: routePerson.family,
      value: trimmed,
    }
  }

  private resolvePersonFromDelivery(deliveryKey: string): VerifiedPerson | undefined {
    const identity = parseIngressDeliveryKey(deliveryKey)
    if (identity.provider !== 'feishu') return undefined
    const matchesStatic = this.tasks !== undefined
      && identity.appId === this.tasks.route.person.appId
      && identity.tenantId === this.tasks.route.person.tenantId
    const matchesCloud = this.cloudDeployment !== undefined
      && this.cloudDeployment.listBoundGroupRoutes().some(
        route => route.appId === identity.appId && (route.feishuTenantId === undefined || route.feishuTenantId === identity.tenantId),
      )
    if (!matchesStatic && !matchesCloud) return undefined
    const family = identity.senderFamily ?? this.tasks?.route.person.family ?? 'open_id'
    const senderValue = identity.senderIds?.[family] ?? identity.senderId
    if (!senderValue || senderValue.trim() === '') return undefined
    const appId = parseFeishuAppId(identity.appId)
    const tenantId = parseFeishuTenantId(identity.tenantId)
    const senderId = parseFeishuSenderId(senderValue)
    const key = encodePublicationPersonKey({
      provider: 'feishu',
      appId,
      tenantId,
      senderFamily: family,
      senderId,
    })
    const configuredManager = this.managersByKey.get(key)
    if (configuredManager) return configuredManager
    return createVerifiedPerson({
      personId: parsePublicationPersonId(`feishu:${family}:${senderValue}`),
      provider: 'feishu',
      appId,
      tenantId,
      senderFamily: family,
      senderId,
    })
  }

  private selectDesignatedManager(managerSenderId?: string): VerifiedPerson | undefined {
    if (managerSenderId !== undefined && managerSenderId.trim() !== '') {
      const trimmed = managerSenderId.trim()
      for (const manager of this.managersByKey.values()) {
        if (manager.senderId === trimmed || manager.personKey === trimmed || manager.personId === trimmed) {
          return manager
        }
      }
      return undefined
    }
    if (this.managersByKey.size === 1) {
      return this.managersByKey.values().next().value
    }
    return undefined
  }

  private selectCloudDesignatedManager(
    route: BoundFeishuGroupRoute,
    managerSenderId?: string,
  ): VerifiedPerson | undefined {
    const activeRev = this.cloudDeployment?.currentActiveRevision()
    const approverList = activeRev?.manifest !== null && activeRev?.manifest !== undefined
      ? activeRev.manifest.desiredAudience.approvers
      : route.approvers
    const candidates = approverList.map(approver => createVerifiedPerson({
      personId: parsePublicationPersonId(`feishu:${approver.family}:${approver.value}`),
      provider: 'feishu',
      appId: parseFeishuAppId(approver.appId),
      tenantId: parseFeishuTenantId(approver.tenantId),
      senderFamily: approver.family,
      senderId: parseFeishuSenderId(approver.value),
      ...(approver.label !== undefined ? { displayName: approver.label } : {}),
    }))
    if (managerSenderId !== undefined && managerSenderId.trim() !== '') {
      const trimmed = managerSenderId.trim()
      return candidates.find(m => m.senderId === trimmed || m.personKey === trimmed || m.personId === trimmed)
    }
    if (candidates.length === 1) return candidates[0]
    return undefined
  }

  private findActiveCloudRoute(chatId: string): BoundFeishuGroupRoute | undefined {
    if (!this.cloudDeployment) return undefined
    const activeRev = this.cloudDeployment.currentActiveRevision()
    if (!activeRev.ingressEnabled) return undefined
    return this.cloudDeployment.listBoundGroupRoutes().find(
      route => route.chatId === chatId
        && route.enabled
        && route.disabledAt === null
        && route.projectCode === activeRev.projectCode
        && route.recipientPolicy === 'approved_snapshot_to_group'
        && route.groupReadable,
    )
  }

  private findCloudRouteByChat(chatId: string): BoundFeishuGroupRoute | undefined {
    if (!this.cloudDeployment) return undefined
    return this.cloudDeployment.listBoundGroupRoutes().find(route => route.chatId === chatId)
  }

  private isKnownGroupChat(chatId: string): boolean {
    if (this.destinationsByChat.get(chatId)?.destination.chatKind === 'group') return true
    if (this.cloudDeployment?.listBoundGroupRoutes().some(route => route.chatId === chatId) === true) return true
    return false
  }

  private resolveCloudManagerDmChat(
    manager: VerifiedPerson,
    activeDmBindings: readonly ActiveDmBinding[],
  ): string | undefined {
    const localDm = this.managerDmByKey.get(manager.personKey)
      ?? this.tasks?.routeFor({
        provider: 'feishu',
        appId: manager.appId,
        tenantId: manager.tenantId,
        family: manager.senderFamily,
        value: manager.senderId,
      })?.chatId
      ?? this.dmBindingAuthority?.activeDmChatFor({
        provider: 'feishu',
        appId: manager.appId,
        tenantId: manager.tenantId,
        family: manager.senderFamily,
        value: manager.senderId,
      })
    if (localDm !== undefined && !this.isKnownGroupChat(localDm)) {
      const confirmed = activeDmBindings.some(binding => binding.personKey === manager.personKey && binding.chatId === localDm)
      return confirmed ? localDm : undefined
    }
    const observed = activeDmBindings.find(
      binding => binding.personKey === manager.personKey && !this.isKnownGroupChat(binding.chatId),
    )
    return observed?.chatId
  }

  private cloudGrantKeysFor(route: BoundFeishuGroupRoute, revision?: DeploymentRevisionRecord): readonly string[] {
    const manifestAudience = revision?.manifest?.desiredAudience
    const allowlist = manifestAudience !== undefined
      ? [...manifestAudience.readers, ...manifestAudience.approvers]
      : [...route.approvers]
    const keys = new Set<string>()
    for (const person of allowlist) {
      const key = formatPersonKey(person)
      if (this.revokedIngressPersons.has(key)) continue
      if (this.tasks !== undefined && route.projectCode === this.tasks.route.projectCode
        && this.tasks.hasRevokedReader(route.projectCode, person)) continue
      keys.add(key)
    }
    if (keys.size === 0 && this.tasks !== undefined && route.projectCode === this.tasks.route.projectCode) {
      return this.tasks.grantKeys()
    }
    return [...keys]
  }

  private isPersonAuthorizedForCloud(
    person: {
      readonly provider: 'feishu'
      readonly appId: string
      readonly tenantId: string
      readonly senderFamily: 'open_id' | 'user_id' | 'union_id'
      readonly senderId: string
    },
    route: BoundFeishuGroupRoute,
    revision?: DeploymentRevisionRecord,
  ): boolean {
    const key = formatPersonKey({
      provider: 'feishu',
      appId: person.appId,
      tenantId: person.tenantId,
      family: person.senderFamily,
      value: person.senderId,
    })
    if (this.revokedIngressPersons.has(key)) return false
    if (this.tasks !== undefined && route.projectCode === this.tasks.route.projectCode) {
      const role = this.tasks.roleInProject({
        provider: 'feishu',
        appId: person.appId,
        tenantId: person.tenantId,
        family: person.senderFamily,
        value: person.senderId,
      })
      if (role === 'absent') return false
    }
    const manifestAudience = revision?.manifest?.desiredAudience
    const allowlist = manifestAudience !== undefined
      ? [...manifestAudience.readers, ...manifestAudience.approvers]
      : [...route.approvers]
    if (allowlist.length > 0) {
      return allowlist.some(candidate => (
        candidate.appId === person.appId
        && candidate.tenantId === person.tenantId
        && candidate.family === person.senderFamily
        && candidate.value === person.senderId
      ))
    }
    return this.tasks !== undefined && route.projectCode === this.tasks.route.projectCode
  }

  private async readCompletedTaskSnapshot(rawTaskId: string): Promise<LiveTaskPublicationSnapshot | undefined> {
    if (this.teams !== undefined && this.tasks !== undefined) {
      const task = this.teams.task(rawTaskId)
      if (task && task.projectCode === this.tasks.route.projectCode && task.state === 'completed' && task.resultText !== null) {
        const sanitized = sanitizeOutboundText(task.resultText)
        if (sanitized.trim() === '') return undefined
        const manifest = await readSnapshotManifest(task.snapshotPath)
        const sourceRefs = task.readableSnapshotFiles !== undefined && task.readableSnapshotFiles.length > 0
          ? [...task.readableSnapshotFiles]
          : manifest?.guidelines !== undefined
            ? [manifest.guidelines]
            : ['guidelines.md']
        const summarySha256 = hashSummaryText(sanitized)
        const resultVersion = parseResultVersion(`${task.snapshotVersion}:${summarySha256.slice(0, 12)}`)
        const publishable = task.audience === 'group' && manifest?.groupReadable === true
        return {
          targetTenantId: this.tenantId,
          projectCode: parseProjectCode(task.projectCode),
          taskId: parsePublicationTaskId(task.taskId),
          resultVersion,
          sourceSnapshotVersion: parseSnapshotVersion(task.snapshotVersion),
          publishable,
          summaryText: sanitized,
          summarySha256,
          sourceRefs,
          originConversation: {
            chatId: parseFeishuChatId(task.audienceChatId),
            chatKind: task.audience === 'group' ? 'group' : 'dm',
          },
          requesterPersonKey: task.personKey,
        }
      }
    }
    return this.readCompletedCloudTaskSnapshot(rawTaskId)
  }

  private async readCompletedCloudTaskSnapshot(rawTaskId: string): Promise<LiveTaskPublicationSnapshot | undefined> {
    if (!this.cloudDeployment || !this.receipts) return undefined
    let pin = this.cloudDeployment.findPinnedDeliveryByTaskId(rawTaskId)
    if (!pin) {
      for (const candidate of this.cloudDeployment.listPinnedDeliveries()) {
        const candidateReceipt = this.receipts.getReceipt(candidate.deliveryKey)
        if (candidateReceipt && (candidateReceipt.sessionId === rawTaskId || candidateReceipt.requestId === rawTaskId)) {
          pin = candidate
          break
        }
      }
    }
    if (!pin) return undefined
    const receipt = this.receipts.getReceipt(pin.deliveryKey)
    if (!receipt || receipt.status !== 'completed' || receipt.resultText === null) return undefined
    const pinnedSpec = this.cloudDeployment.resolvePinnedExecution(pin)
    if (!pinnedSpec || pinnedSpec.recipientPolicy !== 'approved_snapshot_to_group') {
      return undefined
    }
    const sanitized = sanitizeOutboundText(receipt.resultText)
    if (sanitized.trim() === '') return undefined
    const manifest = await readSnapshotManifest(pinnedSpec.snapshotPath)
    const sourceRefs = pinnedSpec.groupReadableFiles.length > 0
      ? [...pinnedSpec.groupReadableFiles]
      : manifest?.guidelines !== undefined
        ? [manifest.guidelines]
        : [pinnedSpec.manifest.guidelinesFile]
    const summarySha256 = hashSummaryText(sanitized)
    const resultVersion = parseResultVersion(`${pinnedSpec.snapshotVersion}:${summarySha256.slice(0, 12)}`)
    const identity = parseIngressDeliveryKey(pin.deliveryKey)
    if (identity.provider !== 'feishu') return undefined
    const publishable = identity.chatType === 'group' && pinnedSpec.groupReadable && manifest?.groupReadable === true
    const senderFamily = identity.senderFamily ?? 'open_id'
    const senderValue = identity.senderIds?.[senderFamily] ?? identity.senderId
    const requesterPersonKey = encodePublicationPersonKey({
      provider: 'feishu',
      appId: parseFeishuAppId(identity.appId),
      tenantId: parseFeishuTenantId(identity.tenantId),
      senderFamily,
      senderId: parseFeishuSenderId(senderValue),
    })
    return {
      targetTenantId: this.tenantId,
      projectCode: parseProjectCode(pinnedSpec.projectCode),
      taskId: parsePublicationTaskId(pin.taskId ?? rawTaskId),
      resultVersion,
      sourceSnapshotVersion: parseSnapshotVersion(pinnedSpec.snapshotVersion),
      publishable,
      summaryText: sanitized,
      summarySha256,
      sourceRefs,
      originConversation: {
        chatId: parseFeishuChatId(identity.chatId),
        chatKind: identity.chatType === 'group' ? 'group' : 'dm',
      },
      requesterPersonKey,
    }
  }

  private createGrantDirectory(): PublicationGrantDirectory {
    return {
      isPersonActive: (person) => {
        if (this.revokedIngressPersons.has(person.personKey)) return Promise.resolve(false)
        if (this.tasks !== undefined
          && person.appId === this.tasks.route.person.appId
          && person.tenantId === this.tasks.route.person.tenantId) {
          const role = this.tasks.roleInProject({
            provider: 'feishu',
            appId: person.appId,
            tenantId: person.tenantId,
            family: person.senderFamily,
            value: person.senderId,
          })
          if (role === 'absent') return Promise.resolve(false)
          if (this.managersByKey.has(person.personKey)) {
            const dmChatId = this.managerDmByKey.get(person.personKey)
            if (!dmChatId) return Promise.resolve(false)
            return Promise.resolve(this.activeContext.activeDmBindings.some(
              binding => binding.personKey === person.personKey && binding.chatId === dmChatId,
            ))
          }
          return Promise.resolve(true)
        }
        if (this.cloudDeployment !== undefined) {
          const activeRev = this.cloudDeployment.currentActiveRevision()
          if (!activeRev.ingressEnabled) return Promise.resolve(false)
          const routes = this.cloudDeployment.listBoundGroupRoutes().filter(
            r => r.enabled
              && r.disabledAt === null
              && r.projectCode === activeRev.projectCode
              && r.appId === person.appId
              && r.feishuTenantId === person.tenantId,
          )
          const activeApprovers = activeRev.manifest !== null
            ? activeRev.manifest.desiredAudience.approvers
            : routes.flatMap(r => r.approvers)
          const isCloudApprover = routes.length > 0 && activeApprovers.some(a => (
            a.appId === person.appId
            && a.tenantId === person.tenantId
            && a.family === person.senderFamily
            && a.value === person.senderId
          ))
          if (isCloudApprover) {
            return Promise.resolve(this.activeContext.activeDmBindings.some(
              binding => binding.personKey === person.personKey && !this.isKnownGroupChat(binding.chatId),
            ))
          }
          return Promise.resolve(routes.some(route => this.isPersonAuthorizedForCloud(
            person,
            route,
            activeRev,
          )))
        }
        return Promise.resolve(false)
      },
      canRequestPublication: ({ requester, projectCode, destination }) => {
        if (this.tasks !== undefined && this.destinationsByChat.has(destination.chatId)) {
          if (projectCode !== this.tasks.route.projectCode) return Promise.resolve(false)
          return Promise.resolve(this.tasks.roleInProject({
            provider: 'feishu',
            appId: requester.appId,
            tenantId: requester.tenantId,
            family: requester.senderFamily,
            value: requester.senderId,
          }) !== 'absent')
        }
        const route = this.findActiveCloudRoute(destination.chatId)
        if (!route || route.projectCode !== projectCode) return Promise.resolve(false)
        if (requester.appId !== route.appId || (route.feishuTenantId !== undefined && requester.tenantId !== route.feishuTenantId)) {
          return Promise.resolve(false)
        }
        return Promise.resolve(this.isPersonAuthorizedForCloud(
          requester,
          route,
          this.cloudDeployment?.currentActiveRevision(),
        ))
      },
      hasManagerPublicationGrant: ({ manager, projectCode, destination }) => {
        if (this.tasks !== undefined && this.destinationsByChat.has(destination.chatId)) {
          if (projectCode !== this.tasks.route.projectCode) return Promise.resolve(false)
          if (!this.managersByKey.has(manager.personKey)) return Promise.resolve(false)
          return Promise.resolve(this.tasks.roleInProject({
            provider: 'feishu',
            appId: manager.appId,
            tenantId: manager.tenantId,
            family: manager.senderFamily,
            value: manager.senderId,
          }) !== 'absent')
        }
        const route = this.findActiveCloudRoute(destination.chatId)
        if (!route || route.projectCode !== projectCode) return Promise.resolve(false)
        if (this.revokedIngressPersons.has(manager.personKey)) return Promise.resolve(false)
        if (this.tasks !== undefined && projectCode === this.tasks.route.projectCode) {
          if (this.tasks.roleInProject({
            provider: 'feishu',
            appId: manager.appId,
            tenantId: manager.tenantId,
            family: manager.senderFamily,
            value: manager.senderId,
          }) === 'absent') {
            return Promise.resolve(false)
          }
        }
        const activeRev = this.cloudDeployment?.currentActiveRevision()
        const activeApprovers = activeRev?.manifest !== null && activeRev?.manifest !== undefined
          ? activeRev.manifest.desiredAudience.approvers
          : route.approvers
        return Promise.resolve(activeApprovers.some(approver => (
          approver.appId === manager.appId
          && approver.tenantId === manager.tenantId
          && approver.family === manager.senderFamily
          && approver.value === manager.senderId
        )))
      },
      isDestinationActive: ({ appId, tenantId, projectCode, destination }) => {
        if (this.tasks !== undefined && this.destinationsByChat.has(destination.chatId)) {
          if (appId !== this.tasks.route.person.appId || tenantId !== this.tasks.route.person.tenantId) {
            return Promise.resolve(false)
          }
          if (projectCode !== this.tasks.route.projectCode) return Promise.resolve(false)
          const entry = this.destinationsByChat.get(destination.chatId)
          return Promise.resolve(entry !== undefined && entry.destination.chatKind === destination.chatKind)
        }
        const route = this.findActiveCloudRoute(destination.chatId)
        if (!route) return Promise.resolve(false)
        return Promise.resolve(
          destination.chatKind === 'group'
          && route.appId === appId
          && route.feishuTenantId === tenantId
          && route.projectCode === projectCode,
        )
      },
      hasAudienceReadGrant: ({ member, projectCode }) => {
        if (this.revokedIngressPersons.has(encodePublicationPersonKey({
          provider: 'feishu',
          appId: member.appId,
          tenantId: member.tenantId,
          senderFamily: member.senderFamily,
          senderId: member.senderId,
        }))) return Promise.resolve(false)
        if (this.tasks !== undefined && projectCode === this.tasks.route.projectCode) {
          return Promise.resolve(this.tasks.roleInProject({
            provider: 'feishu',
            appId: member.appId,
            tenantId: member.tenantId,
            family: member.senderFamily,
            value: member.senderId,
          }) !== 'absent')
        }
        if (this.cloudDeployment !== undefined) {
          const activeRev = this.cloudDeployment.currentActiveRevision()
          if (!activeRev.ingressEnabled || activeRev.projectCode !== projectCode) return Promise.resolve(false)
          const route = this.cloudDeployment.listBoundGroupRoutes().find(
            r => (
              r.enabled
              && r.disabledAt === null
              && r.projectCode === projectCode
              && r.appId === member.appId
              && r.feishuTenantId === member.tenantId
            ),
          )
          if (!route) return Promise.resolve(false)
          return Promise.resolve(this.isPersonAuthorizedForCloud(
            member,
            route,
            activeRev,
          ))
        }
        return Promise.resolve(false)
      },
      verifyManagerPrivateDm: ({ manager, appId, tenantId, chatId }) => {
        if (manager.appId !== appId || manager.tenantId !== tenantId) return Promise.resolve(false)
        if (this.isKnownGroupChat(chatId)) return Promise.resolve(false)
        if (this.managersByKey.has(manager.personKey)) {
          const configuredChat = this.managerDmByKey.get(manager.personKey)
          if (!configuredChat || configuredChat !== chatId) return Promise.resolve(false)
          return Promise.resolve(this.activeContext.activeDmBindings.some(
            binding => binding.personKey === manager.personKey && binding.chatId === chatId,
          ))
        }
        const localDm = this.tasks?.routeFor({
          provider: 'feishu',
          appId: manager.appId,
          tenantId: manager.tenantId,
          family: manager.senderFamily,
          value: manager.senderId,
        })?.chatId ?? this.dmBindingAuthority?.activeDmChatFor({
          provider: 'feishu',
          appId: manager.appId,
          tenantId: manager.tenantId,
          family: manager.senderFamily,
          value: manager.senderId,
        })
        if (localDm !== undefined && localDm !== chatId) return Promise.resolve(false)
        return Promise.resolve(this.activeContext.activeDmBindings.some(
          binding => binding.personKey === manager.personKey && binding.chatId === chatId,
        ))
      },
    }
  }

  private createTaskReader(): PublicationTaskReader {
    return {
      readTaskSummary: async ({ targetTenantId, projectCode, taskId }) => {
        if (targetTenantId !== this.tenantId) return undefined
        const snapshot = await this.readCompletedTaskSnapshot(taskId)
        if (!snapshot || snapshot.projectCode !== projectCode) return undefined
        return snapshot
      },
    }
  }

  private createAudienceResolver(): PublicationAudienceResolver {
    return {
      resolveDestinationAudience: ({ appId, tenantId, destination }) => {
        const observation = this.activeContext.destinationAudience
        const nowMs = this.now()
        const ownBotId = this.destinationsByChat.has(destination.chatId)
          ? this.config?.ownBotSenderId
          : (this.findCloudRouteByChat(destination.chatId)?.botOpenId ?? this.config?.ownBotSenderId)
        if (!observation || !ownBotId) {
          return Promise.resolve({
            destination,
            complete: false,
            ownBotSenderId: parseFeishuSenderId(ownBotId ?? 'unknown-bot'),
            members: [],
            fetchedAt: nowMs,
          })
        }
        const observedAt = Date.parse(observation.observedAt)
        const fresh = Number.isFinite(observedAt) && observedAt <= nowMs && nowMs - observedAt <= this.limits.audienceMaxAgeMs
        const members = observation.members.map(key => parseMemberKey(key, appId, tenantId, ownBotId))
        return Promise.resolve({
          destination,
          complete: observation.complete && fresh,
          ownBotSenderId: parseFeishuSenderId(ownBotId),
          members,
          fetchedAt: Number.isFinite(observedAt) ? observedAt : nowMs,
        })
      },
    }
  }

  private createSourceChecker(): PublicationSourceReadabilityChecker {
    return {
      checkSourceReadability: async ({ projectCode, sourceSnapshotVersion, sourceRefs, destination }) => {
        if (this.tasks !== undefined && this.teams !== undefined && this.destinationsByChat.has(destination.chatId)) {
          if (projectCode !== this.tasks.route.projectCode) {
            return { readable: false, unreadableRefs: [...sourceRefs], reason: 'Project does not match runtime publication share' }
          }
          const destEntry = this.destinationsByChat.get(destination.chatId)
          if (!destEntry || !destEntry.sourceReadable) {
            return { readable: false, unreadableRefs: [...sourceRefs], reason: 'Destination is not approved for snapshot source reading' }
          }
          const task = this.teams.listTasks().find(item => item.snapshotVersion === sourceSnapshotVersion && item.audience === 'group')
          if (!task) {
            return { readable: false, unreadableRefs: [...sourceRefs], reason: 'Pinned group snapshot is unavailable' }
          }
          const manifest = await readSnapshotManifest(task.snapshotPath)
          if (!manifest || !manifest.groupReadable) {
            return { readable: false, unreadableRefs: [...sourceRefs], reason: 'Pinned snapshot is not marked group-readable' }
          }
          if (manifest.groupReadableFiles !== undefined) {
            const allowed = new Set(manifest.groupReadableFiles)
            const unreadable = sourceRefs.filter(ref => !allowed.has(ref))
            if (unreadable.length > 0) {
              return {
                readable: false,
                unreadableRefs: unreadable,
                reason: 'One or more cited snapshot files are outside groupReadableFiles',
              }
            }
          }
          return { readable: true, unreadableRefs: [] }
        }
        const route = this.findActiveCloudRoute(destination.chatId)
        if (!route || route.projectCode !== projectCode || !route.groupReadable) {
          return { readable: false, unreadableRefs: [...sourceRefs], reason: 'Destination is not an active group-readable bound route' }
        }
        const revision = this.cloudDeployment?.findRevisionBySnapshotVersion(projectCode, sourceSnapshotVersion)
        if (!revision || revision.snapshotPath === null) {
          return { readable: false, unreadableRefs: [...sourceRefs], reason: 'Pinned cloud snapshot is unavailable' }
        }
        const manifest = await readSnapshotManifest(revision.snapshotPath)
        if (!manifest || !manifest.groupReadable) {
          return { readable: false, unreadableRefs: [...sourceRefs], reason: 'Pinned cloud snapshot is not marked group-readable' }
        }
        if (manifest.groupReadableFiles !== undefined) {
          const allowed = new Set(manifest.groupReadableFiles)
          const unreadable = sourceRefs.filter(ref => !allowed.has(ref))
          if (unreadable.length > 0) {
            return {
              readable: false,
              unreadableRefs: unreadable,
              reason: 'One or more cited snapshot files are outside groupReadableFiles',
            }
          }
        }
        return { readable: true, unreadableRefs: [] }
      },
    }
  }

  private async withContext<T>(context: ScopedIngressContext, work: () => Promise<T>): Promise<T> {
    const previous = this.activeContext
    this.activeContext = context
    try {
      return await work()
    } finally {
      this.activeContext = previous
    }
  }

  private async serialized<T>(work: () => Promise<T>): Promise<T> {
    const run = this.operationChain.then(work)
    this.operationChain = run.then(() => undefined, () => undefined)
    return run
  }
}
