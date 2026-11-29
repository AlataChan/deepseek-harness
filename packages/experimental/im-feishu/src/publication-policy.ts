/**
 * Fail-closed authorization, payload integrity, callback verification, audience coverage,
 * and source-readability policy checks for Stage 3 manager-approved text publication.
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu/publication-policy
 */

import { Buffer } from 'node:buffer'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import { sanitizeOutboundText } from './feishu-normalizer.ts'
import {
  derivePublicationBindingDigest,
  hashSummaryText,
  type DestinationMember,
  type LiveTaskPublicationSnapshot,
  type ManagerApprovalCallback,
  type ProjectCode,
  type PublicationAudienceResolver,
  type PublicationChatKind,
  type PublicationContentRequest,
  type PublicationDenialCode,
  type PublicationDestination,
  type PublicationGrantDirectory,
  type PublicationSourceReadabilityChecker,
  type PublicationTaskId,
  type PublicationTaskReader,
  type ResultVersion,
  type SnapshotVersion,
  type TextPublicationRecord,
  type VerifiedPerson,
} from './publication-types.ts'
import type { FeishuAppId, FeishuChatId, FeishuTenantId, TargetTenantId } from './types.ts'

/** Outcome of validating a candidate publication payload before storage or dispatch. */
export type ContentValidationResult =
  | {
    readonly ok: true
    readonly summaryText: string
    readonly summarySha256: string
  }
  | {
    readonly ok: false
    readonly code: 'file_recipient_access_unverified' | 'summary_invalid'
    readonly reason: string
  }

/** Outcome of verifying a single-use manager approval callback against a durable record. */
export type CallbackVerificationResult =
  | { readonly ok: true }
  | {
    readonly ok: false
    readonly code: PublicationDenialCode
    readonly reason: string
  }

type LivePublicationAuthorizationBase = {
  readonly provider: 'feishu'
  readonly appId: FeishuAppId
  readonly tenantId: FeishuTenantId
  readonly targetTenantId: TargetTenantId
  readonly projectCode: ProjectCode
  readonly taskId: PublicationTaskId
  readonly resultVersion: ResultVersion
  readonly sourceSnapshotVersion: SnapshotVersion
  readonly sourceRefs: readonly string[]
  readonly summaryText: string
  readonly summarySha256: string
  readonly destination: PublicationDestination
  readonly requester: VerifiedPerson
  readonly designatedManager: VerifiedPerson
  readonly grants: PublicationGrantDirectory
  readonly tasks: PublicationTaskReader
  readonly audience: PublicationAudienceResolver
  readonly sources: PublicationSourceReadabilityChecker
}

/** Inputs required to evaluate current live grants, task, audience, and source readability. */
export type LivePublicationAuthorizationInput =
  | (LivePublicationAuthorizationBase & {
    readonly phase: 'request' | 'approval'
    readonly approvalChannel: {
      readonly chatId: FeishuChatId
      readonly chatKind: PublicationChatKind
    }
  })
  | (LivePublicationAuthorizationBase & {
    readonly phase: 'send'
  })

/** Outcome of verifying manager authorization and exact private DM ownership for an approval prompt. */
export type ApprovalChannelAuthorizationResult =
  | { readonly ok: true }
  | {
    readonly ok: false
    readonly code: 'approval_channel_unauthorized' | 'manager_revoked' | 'tenant_or_app_mismatch'
    readonly suppress: boolean
    readonly reason: string
  }

/** Outcome of live five-authority publication authorization evaluation. */
export type LivePublicationAuthorizationResult =
  | {
    readonly ok: true
    readonly liveTask: LiveTaskPublicationSnapshot
    readonly verifiedRecipientCount: number
  }
  | {
    readonly ok: false
    readonly code: PublicationDenialCode
    readonly reason: string
  }

/**
 * Validate a candidate publication payload.
 * File requests always fail closed until separate per-recipient file-access verification is qualified.
 * Text summaries must already match outbound sanitization so approved bytes equal sent bytes.
 *
 * @param content - Candidate text summary or file delivery payload.
 * @param maxSummaryBytes - Configured UTF-8 byte ceiling for approved summary text.
 * @returns Validated immutable text and SHA-256 digest, or a fail-closed denial.
 */
export function validatePublicationContent(
  content: PublicationContentRequest,
  maxSummaryBytes: number,
): ContentValidationResult {
  switch (content.kind) {
    case 'file':
      return {
        ok: false,
        code: 'file_recipient_access_unverified',
        reason: 'File delivery requires separate per-recipient access verification and is denied by the text publication workflow',
      }
    case 'text_summary': {
      if (content.text.includes('\0')) {
        return {
          ok: false,
          code: 'summary_invalid',
          reason: 'Summary text cannot contain NUL bytes',
        }
      }
      if (content.text.trim().length === 0) {
        return {
          ok: false,
          code: 'summary_invalid',
          reason: 'Summary text cannot be empty',
        }
      }
      if (Buffer.byteLength(content.text, 'utf8') > maxSummaryBytes) {
        return {
          ok: false,
          code: 'summary_invalid',
          reason: 'Summary text exceeds configured byte limit',
        }
      }
      if (sanitizeOutboundText(content.text) !== content.text) {
        return {
          ok: false,
          code: 'summary_invalid',
          reason: 'Summary text must already be sanitized so approved text matches outbound text byte-for-byte',
        }
      }
      return {
        ok: true,
        summaryText: content.text,
        summarySha256: hashSummaryText(content.text),
      }
    }
    /* v8 ignore next 2 -- closed-union exhaustiveness guard */
    default:
      return assertNever(content, 'PublicationContentRequest.kind')
  }
}

/**
 * Verify that an authenticated manager approval callback matches the durable pending publication's
 * exact app/tenant namespace, published prompt message, approval channel, manager identity,
 * task, result version, destination, immutable summary digest, and binding digest.
 *
 * @param input - Durable publication record, authenticated callback, current timestamp, and replay flag.
 * @returns Verification success or the specific fail-closed denial code.
 */
export function verifyManagerApprovalCallback(input: {
  readonly record: TextPublicationRecord
  readonly callback: ManagerApprovalCallback
  readonly nowMs: number
  readonly callbackAlreadyConsumed: boolean
}): CallbackVerificationResult {
  const { record, callback, nowMs, callbackAlreadyConsumed } = input

  if (
    callback.appId !== record.appId
    || callback.tenantId !== record.tenantId
    || callback.actor.appId !== record.appId
    || callback.actor.tenantId !== record.tenantId
  ) {
    return {
      ok: false,
      code: 'tenant_or_app_mismatch',
      reason: 'Approval callback app or tenant does not match the publication record',
    }
  }

  if (record.approvalChannel.openMessageId === null) {
    return {
      ok: false,
      code: 'approval_card_not_published',
      reason: 'Approval prompt has no bound published message identifier',
    }
  }

  if (callbackAlreadyConsumed || record.state !== 'pending_approval') {
    return {
      ok: false,
      code: 'callback_replayed',
      reason: 'Approval callback was already consumed or publication is no longer pending approval',
    }
  }

  if (nowMs >= record.expiresAt) {
    return {
      ok: false,
      code: 'approval_expired',
      reason: 'Approval prompt has expired',
    }
  }

  if (
    callback.chatId !== record.approvalChannel.chatId
    || callback.chatKind !== record.approvalChannel.chatKind
  ) {
    return {
      ok: false,
      code: 'cross_group_replay',
      reason: 'Approval callback arrived from a conversation different from its bound approval channel',
    }
  }

  if (callback.openMessageId !== record.approvalChannel.openMessageId) {
    return {
      ok: false,
      code: 'callback_message_mismatch',
      reason: 'Approval callback message identifier does not match the published approval prompt',
    }
  }

  if (
    callback.actor.personKey !== record.designatedManager.personKey
    || callback.actor.personId !== record.designatedManager.personId
  ) {
    return {
      ok: false,
      code: 'approver_mismatch',
      reason: 'Approval callback actor does not match the designated verified manager',
    }
  }

  if (callback.taskId !== record.taskId) {
    return {
      ok: false,
      code: 'task_unavailable',
      reason: 'Approval callback task identifier does not match the publication record',
    }
  }

  if (callback.resultVersion !== record.resultVersion) {
    return {
      ok: false,
      code: 'version_changed',
      reason: 'Approval callback result version does not match the publication record',
    }
  }

  if (
    callback.destination.chatId !== record.destination.chatId
    || callback.destination.chatKind !== record.destination.chatKind
  ) {
    return {
      ok: false,
      code: 'destination_changed',
      reason: 'Approval callback destination does not match the bound publication destination',
    }
  }

  if (
    hashSummaryText(record.summaryText) !== record.summarySha256
    || callback.summarySha256 !== record.summarySha256
  ) {
    return {
      ok: false,
      code: 'summary_changed',
      reason: 'Summary digest no longer matches the immutable text bound to this approval',
    }
  }

  const expectedDigest = derivePublicationBindingDigest({
    provider: record.provider,
    appId: record.appId,
    tenantId: record.tenantId,
    targetTenantId: record.targetTenantId,
    managerPersonKey: record.designatedManager.personKey,
    projectCode: record.projectCode,
    taskId: record.taskId,
    resultVersion: record.resultVersion,
    sourceSnapshotVersion: record.sourceSnapshotVersion,
    destination: record.destination,
    summarySha256: record.summarySha256,
  })
  if (
    record.approvalBindingDigest !== expectedDigest
    || callback.approvalBindingDigest !== expectedDigest
  ) {
    return {
      ok: false,
      code: 'summary_changed',
      reason: 'Approval binding digest mismatch detected',
    }
  }

  return { ok: true }
}

function isOwnBotMember(
  member: DestinationMember,
  appId: FeishuAppId,
  tenantId: FeishuTenantId,
  ownBotSenderId: string,
): boolean {
  return member.kind === 'bot'
    && member.appId === appId
    && member.tenantId === tenantId
    && member.senderFamily === 'open_id'
    && member.senderId === ownBotSenderId
}

function sameSourceRefs(expected: readonly string[], actual: readonly string[]): boolean {
  return expected.length === actual.length && expected.every((ref, index) => ref === actual[index])
}

function formatThrownError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function verifyApprovalPrivateDm(input: {
  readonly appId: FeishuAppId
  readonly tenantId: FeishuTenantId
  readonly designatedManager: VerifiedPerson
  readonly approvalChannel: {
    readonly chatId: FeishuChatId
    readonly chatKind: PublicationChatKind
  }
  readonly grants: PublicationGrantDirectory
}): Promise<ApprovalChannelAuthorizationResult> {
  if (input.approvalChannel.chatKind !== 'dm') {
    return {
      ok: false,
      code: 'approval_channel_unauthorized',
      suppress: true,
      reason: 'Manager approval prompts must target a verified private DM, never a group chat',
    }
  }

  try {
    const ownsPrivateDm = await input.grants.verifyManagerPrivateDm({
      manager: input.designatedManager,
      appId: input.appId,
      tenantId: input.tenantId,
      chatId: input.approvalChannel.chatId,
    })
    if (!ownsPrivateDm) {
      return {
        ok: false,
        code: 'approval_channel_unauthorized',
        suppress: true,
        reason: 'Approval chat is not an active verified private DM owned by the designated manager',
      }
    }
  } catch (error) {
    return {
      ok: false,
      code: 'approval_channel_unauthorized',
      suppress: false,
      reason: `Approval private DM verification failed closed: ${formatThrownError(error)}`,
    }
  }

  return { ok: true }
}

/**
 * Verify that the designated manager currently holds an active publication grant and that
 * the target approval channel is an active private DM exclusively owned by that manager
 * under the exact app and tenant namespace. Never permits sending pre-approval text to a group.
 *
 * @param input - App/tenant, project, destination, designated manager, approval channel, and grant directory.
 * @returns Authorization success or fail-closed denial distinguishing suppress versus transient hold.
 */
export async function verifyApprovalChannelAuthorization(input: {
  readonly appId: FeishuAppId
  readonly tenantId: FeishuTenantId
  readonly projectCode: ProjectCode
  readonly destination: PublicationDestination
  readonly designatedManager: VerifiedPerson
  readonly approvalChannel: {
    readonly chatId: FeishuChatId
    readonly chatKind: PublicationChatKind
  }
  readonly grants: PublicationGrantDirectory
}): Promise<ApprovalChannelAuthorizationResult> {
  if (
    input.designatedManager.appId !== input.appId
    || input.designatedManager.tenantId !== input.tenantId
  ) {
    return {
      ok: false,
      code: 'tenant_or_app_mismatch',
      suppress: true,
      reason: 'Designated manager belongs to a different app or tenant',
    }
  }

  try {
    if (!await input.grants.isPersonActive(input.designatedManager)) {
      return {
        ok: false,
        code: 'manager_revoked',
        suppress: true,
        reason: 'Designated manager binding is no longer active',
      }
    }
    if (!await input.grants.hasManagerPublicationGrant({
      manager: input.designatedManager,
      projectCode: input.projectCode,
      destination: input.destination,
    })) {
      return {
        ok: false,
        code: 'manager_revoked',
        suppress: true,
        reason: 'Designated manager lacks an active publication approval grant for this project and destination',
      }
    }
  } catch (error) {
    return {
      ok: false,
      code: 'manager_revoked',
      suppress: false,
      reason: `Manager authorization check failed closed: ${formatThrownError(error)}`,
    }
  }

  return verifyApprovalPrivateDm({
    appId: input.appId,
    tenantId: input.tenantId,
    designatedManager: input.designatedManager,
    approvalChannel: input.approvalChannel,
    grants: input.grants,
  })
}

/**
 * Evaluate all live authorities before requesting, approving, or dispatching a widened text publication:
 * immutable text integrity, active manager/requester/destination grants, live publishable task & exact version,
 * complete live destination audience coverage, and destination source readability.
 * Any exception thrown by an authority fails closed.
 *
 * @param input - Publication identity fields and typed authority ports.
 * @returns Authorized live task snapshot and recipient count, or a fail-closed denial.
 */
export async function evaluateLivePublicationAuthorization(
  input: LivePublicationAuthorizationInput,
): Promise<LivePublicationAuthorizationResult> {
  if (hashSummaryText(input.summaryText) !== input.summarySha256) {
    return {
      ok: false,
      code: 'summary_changed',
      reason: 'Stored summary text does not match its immutable SHA-256 digest',
    }
  }

  // 1. Live grants & active bindings
  try {
    if (!await input.grants.isPersonActive(input.designatedManager)) {
      return {
        ok: false,
        code: 'manager_revoked',
        reason: 'Designated manager binding is no longer active',
      }
    }
    if (!await input.grants.hasManagerPublicationGrant({
      manager: input.designatedManager,
      projectCode: input.projectCode,
      destination: input.destination,
    })) {
      return {
        ok: false,
        code: input.phase === 'send' ? 'manager_revoked' : 'approver_lacks_manager_grant',
        reason: 'Designated manager lacks an active publication approval grant for this project and destination',
      }
    }
    if (!await input.grants.isPersonActive(input.requester)) {
      return {
        ok: false,
        code: 'requester_revoked',
        reason: 'Requester binding is no longer active',
      }
    }
    if (!await input.grants.canRequestPublication({
      requester: input.requester,
      projectCode: input.projectCode,
      taskId: input.taskId,
      destination: input.destination,
    })) {
      return {
        ok: false,
        code: input.phase === 'send' ? 'requester_revoked' : 'requester_not_authorized',
        reason: 'Requester lacks an active grant to publish this task to the destination',
      }
    }
    if (!await input.grants.isDestinationActive({
      appId: input.appId,
      tenantId: input.tenantId,
      projectCode: input.projectCode,
      destination: input.destination,
    })) {
      return {
        ok: false,
        code: input.phase === 'send' ? 'destination_revoked' : 'destination_not_allowed',
        reason: 'Target destination is not active for widened publication in this project',
      }
    }
  } catch (error) {
    return {
      ok: false,
      code: input.phase === 'send' ? 'manager_revoked' : 'requester_not_authorized',
      reason: `Grant directory check failed closed: ${formatThrownError(error)}`,
    }
  }

  if (input.phase !== 'send') {
    const channelAuth = await verifyApprovalPrivateDm({
      appId: input.appId,
      tenantId: input.tenantId,
      designatedManager: input.designatedManager,
      approvalChannel: input.approvalChannel,
      grants: input.grants,
    })
    if (!channelAuth.ok) {
      return {
        ok: false,
        code: channelAuth.code,
        reason: channelAuth.reason,
      }
    }
  }

  // 2. Live task & immutable summary version check
  let liveTask: LiveTaskPublicationSnapshot | undefined
  try {
    liveTask = await input.tasks.readTaskSummary({
      targetTenantId: input.targetTenantId,
      projectCode: input.projectCode,
      taskId: input.taskId,
      resultVersion: input.resultVersion,
    })
  } catch (error) {
    return {
      ok: false,
      code: 'task_unavailable',
      reason: `Task summary lookup failed closed: ${formatThrownError(error)}`,
    }
  }

  if (
    !liveTask
    || !liveTask.publishable
    || liveTask.targetTenantId !== input.targetTenantId
    || liveTask.projectCode !== input.projectCode
    || liveTask.taskId !== input.taskId
  ) {
    return {
      ok: false,
      code: 'task_unavailable',
      reason: 'Task is missing, mismatched, or no longer publishable',
    }
  }

  if (liveTask.requesterPersonKey !== input.requester.personKey) {
    let requesterHasManagerGrant = false
    try {
      requesterHasManagerGrant = await input.grants.hasManagerPublicationGrant({
        manager: input.requester,
        projectCode: input.projectCode,
        destination: input.destination,
      })
    } catch {
      // Grant lookup errors fail closed as missing manager authority.
      requesterHasManagerGrant = false
    }
    if (!requesterHasManagerGrant) {
      return {
        ok: false,
        code: input.phase === 'send' ? 'requester_revoked' : 'requester_not_authorized',
        reason: 'A different requester without a manager grant cannot publish another person\'s task',
      }
    }
  }

  if (
    liveTask.resultVersion !== input.resultVersion
    || liveTask.sourceSnapshotVersion !== input.sourceSnapshotVersion
  ) {
    return {
      ok: false,
      code: 'version_changed',
      reason: 'Task result version or pinned source snapshot version changed',
    }
  }

  if (
    liveTask.summarySha256 !== input.summarySha256
    || liveTask.summaryText !== input.summaryText
  ) {
    return {
      ok: false,
      code: 'summary_changed',
      reason: 'Live task summary text changed from the exact bound summary version',
    }
  }

  if (!sameSourceRefs(input.sourceRefs, liveTask.sourceRefs)) {
    return {
      ok: false,
      code: 'source_unreadable',
      reason: 'Cited source references changed from the bound summary inputs',
    }
  }

  // 3. Live complete destination audience check
  let humanRecipients: DestinationMember[]
  try {
    const snapshot = await input.audience.resolveDestinationAudience({
      appId: input.appId,
      tenantId: input.tenantId,
      destination: input.destination,
    })
    if (
      snapshot.destination.chatId !== input.destination.chatId
      || snapshot.destination.chatKind !== input.destination.chatKind
    ) {
      return {
        ok: false,
        code: 'destination_changed',
        reason: 'Resolved audience snapshot belongs to a different destination',
      }
    }
    if (!snapshot.complete) {
      return {
        ok: false,
        code: 'audience_incomplete',
        reason: 'Destination membership list is incomplete',
      }
    }

    humanRecipients = []
    for (const member of snapshot.members) {
      if (isOwnBotMember(member, input.appId, input.tenantId, snapshot.ownBotSenderId)) {
        continue
      }
      if (
        member.kind !== 'user'
        || member.appId !== input.appId
        || member.tenantId !== input.tenantId
      ) {
        return {
          ok: false,
          code: 'audience_unverified_member',
          reason: 'Destination contains an unverified member, foreign bot, or cross-tenant identity',
        }
      }
      humanRecipients.push(member)
    }

    if (humanRecipients.length === 0) {
      return {
        ok: false,
        code: 'audience_empty',
        reason: 'Destination has no verified human recipients',
      }
    }

    for (const member of humanRecipients) {
      if (!await input.grants.hasAudienceReadGrant({
        member,
        projectCode: input.projectCode,
        destination: input.destination,
      })) {
        return {
          ok: false,
          code: 'audience_ungranted_member',
          reason: 'Destination contains a member without an active audience read grant',
        }
      }
    }
  } catch (error) {
    return {
      ok: false,
      code: 'audience_check_failed',
      reason: `Destination audience verification failed closed: ${formatThrownError(error)}`,
    }
  }

  // 4. Live source readability check
  try {
    const readability = await input.sources.checkSourceReadability({
      projectCode: input.projectCode,
      taskId: input.taskId,
      sourceSnapshotVersion: input.sourceSnapshotVersion,
      sourceRefs: input.sourceRefs,
      destination: input.destination,
    })
    if (!readability.readable || readability.unreadableRefs.length > 0) {
      return {
        ok: false,
        code: 'source_unreadable',
        reason: readability.reason ?? 'One or more cited sources are not readable by the destination audience',
      }
    }
  } catch (error) {
    return {
      ok: false,
      code: 'source_check_failed',
      reason: `Source readability check failed closed: ${formatThrownError(error)}`,
    }
  }

  return {
    ok: true,
    liveTask,
    verifiedRecipientCount: humanRecipients.length,
  }
}
