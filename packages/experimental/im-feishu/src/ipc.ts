/**
 * Versioned NDJSON IPC over Unix domain sockets and inherited systemd socket streams.
 *
 * Implements strict schema validation, frame bounding, stream lifecycle management,
 * and bounded asynchronous teardown for tenant runtime isolation.
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu/ipc
 */

import { createServer, createConnection } from 'node:net'
import type { Server, Socket } from 'node:net'
import { randomUUID } from 'node:crypto'
import { MAX_FRAME_BYTES, NdjsonLineBuffer } from './ndjson-framing.ts'
import { publishedConversationTurnSchema, type PublishedConversationTurn } from './published-conversation.ts'
export { MAX_FRAME_BYTES, NdjsonLineBuffer } from './ndjson-framing.ts'
import type { Readable, Writable } from 'node:stream'
import { fstatSync } from 'node:fs'
import { promises as fs } from 'node:fs'
import { verifySystemdTenantSocket } from './socket-authentication.ts'
import { z } from 'zod'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { Branded } from '@deepseek-ai/dsh-brand'
import {
  listInteractionsRequestSchema, listInteractionsResponseSchema,
  answerInteractionRequestSchema, answerInteractionResponseSchema,
  type ListInteractionsRequest, type ListInteractionsResponse, type AnswerInteractionRequest, type AnswerInteractionResponse,
} from './interaction-protocol.ts'
import {
  publicationActionRequestSchema, publicationActionResponseSchema,
  type PublicationAction, type PublicationActionRequest, type PublicationActionResponse, type PublicationActionResult,
} from './publication-protocol.ts'
import { groupMembershipObservationSchema, type GroupMembershipObservation } from './group-audience.ts'
import { dispatchTargetSchema } from './dispatch-target.ts'
import { identifierFamilies } from './person-identity.ts'
import {
  cloudProjectPublicationCardActionSchema,
  projectPublicationStateSchema,
  type CloudProjectPublicationCardActionValue,
} from './cloud-project-publication.ts'
import {
  stageAttachmentChunkInputSchema,
  stagedAttachmentRefSchema,
  type StageAttachmentChunkInput,
  type StagedAttachmentRef,
} from './inbound-attachments.ts'


/** Format protocol version for Unix domain socket IPC framing. */
export const IPC_PROTOCOL_VERSION = 1

/** Default request timeout in milliseconds. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 15000

/** Handshake timeout in milliseconds. */
export const DEFAULT_HANDSHAKE_TIMEOUT_MS = 5000

/** Default connect timeout in milliseconds. */
export const DEFAULT_CONNECT_TIMEOUT_MS = 5000

/** Default shutdown timeout in milliseconds. */
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 5000

/** Default maximum pending client requests before backpressure rejection. */
export const DEFAULT_MAX_PENDING_REQUESTS = 64

/** Default maximum active concurrent server operations before rejection. */
export const DEFAULT_MAX_ACTIVE_OPERATIONS = 64

/** Default maximum buffered outgoing bytes before awaiting drain. */
export const DEFAULT_MAX_BUFFERED_BYTES = 1024 * 1024

// --- Branded IPC Types ---

/** Branded identifier for an IPC message frame. */
export type IpcMessageId = Branded<'IpcMessageId'>

/** Branded identifier for an IPC delivery key. */
export type IpcDeliveryKey = Branded<'IpcDeliveryKey'>

/** Branded identifier for an IPC tenant identifier. */
export type IpcTenantId = Branded<'IpcTenantId'>

/** Branded identifier for an IPC ingress source identifier. */
export type IpcIngressId = Branded<'IpcIngressId'>

/** Branded identifier for an IPC operator identifier. */
export type IpcOperatorId = Branded<'IpcOperatorId'>

/**
 * Brand a raw string as an IpcMessageId.
 *
 * @param value - Raw message ID.
 * @returns Branded IpcMessageId.
 */
export function parseIpcMessageId(value: string): IpcMessageId {
  if (value.trim() === '') throw new TypeError('IpcMessageId cannot be empty')
  return brandString<IpcMessageId>(value)
}

/**
 * Brand a raw string as an IpcDeliveryKey.
 *
 * @param value - Raw delivery key.
 * @returns Branded IpcDeliveryKey.
 */
export function parseIpcDeliveryKey(value: string): IpcDeliveryKey {
  if (value.trim() === '') throw new TypeError('IpcDeliveryKey cannot be empty')
  return brandString<IpcDeliveryKey>(value)
}

/**
 * Brand a raw string as an IpcTenantId.
 *
 * @param value - Raw tenant ID.
 * @returns Branded IpcTenantId.
 */
export function parseIpcTenantId(value: string): IpcTenantId {
  if (value.trim() === '') throw new TypeError('IpcTenantId cannot be empty')
  return brandString<IpcTenantId>(value)
}

/**
 * Brand a raw string as an IpcIngressId.
 *
 * @param value - Raw ingress ID.
 * @returns Branded IpcIngressId.
 */
export function parseIpcIngressId(value: string): IpcIngressId {
  if (value.trim() === '') throw new TypeError('IpcIngressId cannot be empty')
  return brandString<IpcIngressId>(value)
}

/**
 * Brand a raw string as an IpcOperatorId.
 *
 * @param value - Raw operator ID.
 * @returns Branded IpcOperatorId.
 */
export function parseIpcOperatorId(value: string): IpcOperatorId {
  if (value.trim() === '') throw new TypeError('IpcOperatorId cannot be empty')
  return brandString<IpcOperatorId>(value)
}

// --- Wire Schemas (Strict & Discriminated) ---

/**
 * Strict schema validating incoming client handshake.
 */
export const initRequestSchema = z.object({
  id: z.string().min(1),
  type: z.literal('init'),
  protocolVersion: z.number().int(),
  ingressId: z.string().min(1),
  targetTenantId: z.string().min(1),
  workspaceId: z.string().min(1).optional(),
}).strict()
/** Ingress identity and tenant handshake request. */
export type InitRequest = z.infer<typeof initRequestSchema>

/**
 * Strict schema validating incoming prompt delivery.
 */
export const submitDeliveryRequestSchema = z.object({
  id: z.string().min(1),
  type: z.literal('submit_delivery'),
  deliveryKey: z.string().min(1),
  requestId: z.string().min(1),
  operatorId: z.string().min(1),
  prompt: z.string(),
  sessionId: z.string().min(1).nullable(),
  clientTimeZone: z.string().optional(),
  /** Platform id of the message this delivery quotes. Absent when the user did not reply to one. */
  quotedMessageId: z.string().min(1).optional(),
  /** Delivery whose confirmed outbox message id matches the quote. Absent when the quote is unknown. */
  quotedDeliveryKey: z.string().min(1).optional(),
  /** Authoritative platform membership captured by ingress for a group delivery. */
  groupAudience: groupMembershipObservationSchema.optional(),
  /** Optional deployment generation pinned by ingress at admission time. */
  deploymentGeneration: z.number().int().nonnegative().optional(),
  /** Optional verified active private DM chat ID observed by ingress for the requester. */
  requesterDmChatId: z.string().min(1).optional(),
  /** Earlier public replies in the same group thread or verified replies to the same DM. */
  conversationHistory: z.array(publishedConversationTurnSchema).readonly().optional(),
  /** Bounded raw attachments already transferred via `stage_attachment_chunk` for this delivery. */
  attachments: z.array(stagedAttachmentRefSchema).readonly().optional(),
}).strict()
/** Validated durable delivery admission request. */
export type SubmitDeliveryRequest = z.infer<typeof submitDeliveryRequestSchema>

/**
 * Strict schema validating delivery status inquiry.
 */
export const getDeliveryRequestSchema = z.object({
  id: z.string().min(1),
  type: z.literal('get_delivery'),
  deliveryKey: z.string().min(1),
  sessionId: z.string().min(1).optional(),
}).strict()
/** Read-only reconciliation request for one delivery. */
export type GetDeliveryRequest = z.infer<typeof getDeliveryRequestSchema>

/**
 * Strict schema validating delivery cancellation.
 */
export const cancelDeliveryRequestSchema = z.object({
  id: z.string().min(1),
  type: z.literal('cancel_delivery'),
  deliveryKey: z.string().min(1),
}).strict()
/** Cancellation request for an owned delivery. */
export type CancelDeliveryRequest = z.infer<typeof cancelDeliveryRequestSchema>

/**
 * Strict schema validating turn-scoped approval argument lookup.
 */
export const getApprovalContextRequestSchema = z.object({
  id: z.string().min(1),
  type: z.literal('get_approval_context'),
  sessionId: z.string().min(1),
  callId: z.string().min(1).optional(),
}).strict()
/** Phase 2 approval lookup, which never returns tool arguments. */
export type GetApprovalContextRequest = z.infer<typeof getApprovalContextRequestSchema>

/**
 * Strict schema validating keepalive ping.
 */
export const pingRequestSchema = z.object({
  id: z.string().min(1),
  type: z.literal('ping'),
}).strict()
/** Transport liveness request. */
export type PingRequest = z.infer<typeof pingRequestSchema>

/**
 * Owner refresh or revocation. These commands do not open an execution session.
 */
export const routeCommandRequestSchema = z.object({
  id: z.string().min(1),
  type: z.literal('route_command'),
  deliveryKey: z.string().min(1),
  requestId: z.string().min(1),
  operatorId: z.string().min(1),
  command: z.enum(['refresh', 'revoke']),
}).strict()
/** Explicit owner route command. */
export type RouteCommandRequest = z.infer<typeof routeCommandRequestSchema>

/**
 * Send-time grant check. It does not mark a result sent.
 */
export const authorizeResultRequestSchema = z.object({
  id: z.string().min(1),
  type: z.literal('authorize_result'),
  deliveryKey: z.string().min(1),
  sessionId: z.string().min(1).nullable(),
  purpose: z.enum(['intake', 'group_notice']).optional(),
  /** Fresh authoritative platform membership fetched by ingress immediately before delivery. */
  groupAudience: groupMembershipObservationSchema.optional(),
  /** Optional active non-revoked private DM chat ID currently held by ingress for the requester. */
  requesterDmChatId: z.string().min(1).optional(),
}).strict()
/** Request to revalidate the audience and grant before a result leaves the runtime. */
export type AuthorizeResultRequest = z.infer<typeof authorizeResultRequestSchema>

/**
 * Push a freshly fetched authoritative group membership snapshot from ingress to runtime.
 */
export const syncGroupAudienceRequestSchema = z.object({
  id: z.string().min(1),
  type: z.literal('sync_group_audience'),
  chatId: z.string().min(1),
  observation: groupMembershipObservationSchema,
}).strict()
/** Authoritative group membership update from ingress. */
export type SyncGroupAudienceRequest = z.infer<typeof syncGroupAudienceRequestSchema>

/**
 * Record the platform outcome of a result that was already authorized.
 */
export const settleResultRequestSchema = z.object({
  id: z.string().min(1),
  type: z.literal('settle_result'),
  deliveryKey: z.string().min(1),
  outcome: z.enum(['confirmed', 'lost']),
  messageId: z.string().min(1).nullable(),
  purpose: z.enum(['result', 'group_notice']).optional(),
}).strict()
/** Confirmed or lost platform send. */
export type SettleResultRequest = z.infer<typeof settleResultRequestSchema>

/**
 * Authenticated Feishu group binding challenge forwarded from ingress to the tenant runtime.
 */
export const groupBindingChallengeRequestSchema = z.object({
  id: z.string().min(1),
  type: z.literal('group_binding_challenge'),
  provider: z.enum(['feishu', 'dingtalk']).optional(),
  appId: z.string().min(1),
  tenantId: z.string().min(1),
  chatId: z.string().min(1),
  chatType: z.enum(['p2p', 'group']),
  sender: z.object({
    provider: z.enum(['feishu', 'dingtalk']),
    appId: z.string().min(1),
    tenantId: z.string().min(1),
    family: z.enum(identifierFamilies),
    value: z.string().min(1),
  }).strict(),
  senderIds: z.object({
    open_id: z.string().min(1).optional(),
    user_id: z.string().min(1).optional(),
    union_id: z.string().min(1).optional(),
  }).strict().optional(),
  botMentioned: z.boolean(),
  text: z.string(),
  eventId: z.string().min(1),
}).strict()
/** Group binding challenge consumption request sent over tenant IPC. */
export type GroupBindingChallengeRequest = z.infer<typeof groupBindingChallengeRequestSchema>

/**
 * Authenticated Feishu 1:1 private-DM participant verification challenge forwarded from ingress.
 */
export const participantVerificationChallengeRequestSchema = z.object({
  id: z.string().min(1),
  type: z.literal('participant_verification_challenge'),
  provider: z.enum(['feishu', 'dingtalk']).optional(),
  appId: z.string().min(1),
  tenantId: z.string().min(1),
  chatId: z.string().min(1),
  chatType: z.enum(['p2p', 'group']),
  sender: z.object({
    provider: z.enum(['feishu', 'dingtalk']),
    appId: z.string().min(1),
    tenantId: z.string().min(1),
    family: z.enum(identifierFamilies),
    value: z.string().min(1),
  }).strict(),
  senderStaffId: z.string().min(1).optional(),
  senderIds: z.object({
    open_id: z.string().min(1).optional(),
    user_id: z.string().min(1).optional(),
    union_id: z.string().min(1).optional(),
  }).strict().optional(),
  text: z.string(),
  eventId: z.string().min(1),
}).strict()
/** Participant verification challenge consumption request sent over tenant IPC. */
export type ParticipantVerificationChallengeRequest = z.infer<typeof participantVerificationChallengeRequestSchema>

/** Bounded inbound attachment chunk transfer from ingress to the confined tenant runtime. */
export const stageAttachmentChunkRequestSchema = stageAttachmentChunkInputSchema.extend({
  id: z.string().min(1),
  type: z.literal('stage_attachment_chunk'),
}).strict()
/** Bounded attachment chunk IPC request. */
export type StageAttachmentChunkRequest = z.infer<typeof stageAttachmentChunkRequestSchema>

/** Authenticated Feishu card approval decision forwarded from ingress to the tenant runtime. */
export const projectPublicationCardDecisionRequestSchema = z.object({
  id: z.string().min(1),
  type: z.literal('project_publication_card_decision'),
  callbackEventId: z.string().min(1),
  appId: z.string().min(1),
  tenantId: z.string().min(1),
  chatId: z.string().min(1),
  chatKind: z.enum(['dm', 'group']),
  openMessageId: z.string().min(1),
  senderFamily: z.enum(identifierFamilies),
  senderId: z.string().min(1),
  actionValue: cloudProjectPublicationCardActionSchema,
  destinationAudience: groupMembershipObservationSchema.optional(),
}).strict()
/** Authenticated Feishu card approval decision IPC request. */
export type ProjectPublicationCardDecisionRequest = z.infer<typeof projectPublicationCardDecisionRequestSchema>

/**
 * Discriminated union schema validating any incoming client request message.
 */
export const ipcClientMessageSchema = z.discriminatedUnion('type', [
  initRequestSchema,
  submitDeliveryRequestSchema,
  stageAttachmentChunkRequestSchema,
  projectPublicationCardDecisionRequestSchema,
  getDeliveryRequestSchema,
  cancelDeliveryRequestSchema,
  getApprovalContextRequestSchema,
  pingRequestSchema,
  routeCommandRequestSchema,
  authorizeResultRequestSchema,
  syncGroupAudienceRequestSchema,
  settleResultRequestSchema,
  listInteractionsRequestSchema,
  answerInteractionRequestSchema,
  publicationActionRequestSchema,
  groupBindingChallengeRequestSchema,
  participantVerificationChallengeRequestSchema,
])
/** Accepted client protocol messages. */
export type IpcClientMessage = z.infer<typeof ipcClientMessageSchema>

/** Base frame contract for versioned NDJSON messages. */
export interface IpcFrame {
  readonly id: string
  readonly type: string
}

/**
 * Strict schema validating server handshake acknowledgement.
 */
export const initResponseSchema = z.object({
  id: z.string().min(1),
  type: z.literal('init_ack'),
  protocolVersion: z.number().int(),
  tenantId: z.string().min(1),
  workspaceId: z.string().min(1).optional(),
  status: z.literal('ready'),
}).strict()
/** Confirmed tenant protocol handshake. */
export type InitResponse = z.infer<typeof initResponseSchema>

/**
 * Strict schema validating prompt delivery response.
 * Includes truthful outcomes: admitted, completed, failed, cancelled, and unknown.
 */
export const submitDeliveryResponseSchema = z.object({
  id: z.string().min(1),
  type: z.literal('submit_delivery_ack'),
  deliveryKey: z.string().min(1),
  sessionId: z.string().min(1),
  requestId: z.string().min(1),
  status: z.enum(['admitted', 'completed', 'failed', 'cancelled', 'unknown']),
  resultText: z.string().nullable().optional(),
  error: z.string().nullable().optional(),
}).strict()
/** Durable delivery admission acknowledgement. */
export type SubmitDeliveryResponse = z.infer<typeof submitDeliveryResponseSchema>

/**
 * Strict schema validating delivery reconciliation result.
 * `published` is a durable refresh with no session. `refresh_pending` has no version name.
 */
export const deliveryReconciliationResultSchema = z.discriminatedUnion('state', [
  z.object({
    state: z.literal('not_found'),
  }).strict(),
  z.object({
    state: z.literal('published'),
    requestId: z.string().min(1),
    version: z.string().min(1),
  }).strict(),
  z.object({
    state: z.literal('refresh_pending'),
  }).strict(),
  z.object({
    state: z.literal('reserved'),
    requestId: z.string().min(1),
    sessionId: z.string().min(1),
    /** True while this reservation waits in the team execution queue behind a running task. */
    queued: z.boolean().optional(),
  }).strict(),
  z.object({
    state: z.literal('session_mismatch'),
    receiptSessionId: z.string().min(1),
    queriedSessionId: z.string().min(1),
  }).strict(),
  z.object({
    state: z.literal('admitted'),
    requestId: z.string().min(1),
    sessionId: z.string().min(1),
  }).strict(),
  z.object({
    state: z.literal('completed'),
    requestId: z.string().min(1),
    sessionId: z.string().min(1),
    resultText: z.string().nullable(),
    /** True when the confirmed platform message id must be copied onto durable question metadata. */
    correlate: z.boolean().optional(),
  }).strict(),
  z.object({
    state: z.literal('failed'),
    requestId: z.string().min(1),
    sessionId: z.string().min(1),
    error: z.string().nullable(),
  }).strict(),
  z.object({
    state: z.literal('cancelled'),
    requestId: z.string().min(1),
    sessionId: z.string().min(1),
  }).strict(),
  z.object({
    state: z.literal('unknown'),
    requestId: z.string().min(1),
    sessionId: z.string().min(1),
    reason: z.string(),
  }).strict(),
])

/**
 * Strict schema validating get delivery response.
 */
export const getDeliveryResponseSchema = z.object({
  id: z.string().min(1),
  type: z.literal('get_delivery_ack'),
  deliveryKey: z.string().min(1),
  reconciliation: deliveryReconciliationResultSchema,
  intakeAck: z.object({
    taskId: z.string().min(1),
    assistantId: z.string().min(1),
    projectCode: z.string().min(1),
    snapshotVersion: z.string().min(1),
  }).strict().optional(),
}).strict()
/** Recorded delivery state and optional final reply. */
export type GetDeliveryResponse = z.infer<typeof getDeliveryResponseSchema>

/**
 * Strict schema validating cancel delivery response.
 */
export const cancelDeliveryResponseSchema = z.object({
  id: z.string().min(1),
  type: z.literal('cancel_delivery_ack'),
  deliveryKey: z.string().min(1),
  status: z.enum(['cancelled', 'not_found', 'completed', 'failed', 'unknown']),
}).strict()
/** Acknowledgement of requested delivery cancellation. */
export type CancelDeliveryResponse = z.infer<typeof cancelDeliveryResponseSchema>

/**
 * Strict schema validating get approval context response.
 */
export const getApprovalContextResponseSchema = z.object({
  id: z.string().min(1),
  type: z.literal('get_approval_context_ack'),
  sessionId: z.string().min(1),
  context: z.null(),
}).strict()
/** Phase 2 response with no exposed approval context. */
export type GetApprovalContextResponse = z.infer<typeof getApprovalContextResponseSchema>

/** Owner command result. The following schemas are route and send decisions. */
export const routeCommandResponseSchema = z.object({
  id: z.string().min(1),
  type: z.literal('route_command_ack'),
  deliveryKey: z.string().min(1),
  status: z.enum(['completed', 'rejected']),
  detail: z.string().nullable(),
}).strict()
/** Owner command result. `detail` is a version or a rejection reason, never a filesystem path. */
export type RouteCommandResponse = z.infer<typeof routeCommandResponseSchema>

/** Whether this delivery's result may be sent. Uncertain means the send was not confirmed. */
export const authorizeResultResponseSchema = z.object({
  id: z.string().min(1),
  type: z.literal('authorize_result_ack'),
  deliveryKey: z.string().min(1),
  decision: z.enum(['allow', 'deny', 'uncertain']),
  reason: z.string().nullable(),
  /** Chat ID explicitly authorized by the runtime for a group-origin delivery. */
  destinationChatId: z.string().min(1).optional(),
  /** Distinguishes direct group replies, private results, bounded notices, and default origin delivery. */
  destinationKind: z.enum(['origin', 'requester_dm', 'group_notice', 'group_reply']).optional(),
  /** Optional typed dispatch target pinned for this delivery. */
  dispatchTarget: dispatchTargetSchema.optional(),
  /** Optional bounded group-safe status notice text to send only after requester DM delivery confirms. */
  groupNoticeText: z.string().min(1).nullable().optional(),
}).strict()
/** Whether a completed result may be sent. */
export type AuthorizeResultResponse = z.infer<typeof authorizeResultResponseSchema>

/** Confirmation that the runtime recorded the latest authoritative group audience observation. */
export const syncGroupAudienceResponseSchema = z.object({
  id: z.string().min(1),
  type: z.literal('sync_group_audience_ack'),
  chatId: z.string().min(1),
  accepted: z.boolean(),
}).strict()
/** Acknowledgement of an authoritative group audience update. */
export type SyncGroupAudienceResponse = z.infer<typeof syncGroupAudienceResponseSchema>

/** Stored send state for one delivery after a platform outcome. */
export const settleResultResponseSchema = z.object({
  id: z.string().min(1),
  type: z.literal('settle_result_ack'),
  deliveryKey: z.string().min(1),
  status: z.enum(['sent', 'unknown', 'suppressed', 'pending', 'none']),
}).strict()
/** Durable send state after a platform outcome. */
export type SettleResultResponse = z.infer<typeof settleResultResponseSchema>

/** Strict schema validating keepalive pong reply. */
export const pongResponseSchema = z.object({
  id: z.string().min(1),
  type: z.literal('pong'),
}).strict()
/** Transport liveness response. */
export type PongResponse = z.infer<typeof pongResponseSchema>

/**
 * Strict schema validating protocol or operation error envelope.
 */
export const errorResponseSchema = z.object({
  id: z.string().min(1),
  type: z.literal('error'),
  code: z.string().min(1),
  message: z.string(),
}).strict()
/** Correlated protocol or operation failure. */
export type ErrorResponse = z.infer<typeof errorResponseSchema>

/** Result of matching an inbound Feishu group binding challenge on the tenant runtime. */
export const groupBindingChallengeResponseSchema = z.object({
  id: z.string().min(1),
  type: z.literal('group_binding_challenge_ack'),
  matched: z.boolean(),
  challengeId: z.string().min(1).optional(),
  reason: z.string().optional(),
}).strict()
/** Acknowledgement of a group binding challenge attempt. */
export type GroupBindingChallengeResponse = z.infer<typeof groupBindingChallengeResponseSchema>

/** Result of matching an inbound Feishu 1:1 participant verification challenge on the tenant runtime. */
export const participantVerificationChallengeResponseSchema = z.object({
  id: z.string().min(1),
  type: z.literal('participant_verification_challenge_ack'),
  matched: z.boolean(),
  challengeId: z.string().min(1).optional(),
  reason: z.string().optional(),
}).strict()
/** Acknowledgement of a participant verification challenge attempt. */
export type ParticipantVerificationChallengeResponse = z.infer<typeof participantVerificationChallengeResponseSchema>

/** Acknowledgement for one bounded inbound attachment chunk staged in the tenant runtime. */
export const stageAttachmentChunkResponseSchema = z.object({
  id: z.string().min(1),
  type: z.literal('stage_attachment_chunk_ack'),
  attachmentId: z.string().min(1),
  complete: z.boolean(),
  receivedBytes: z.number().int().nonnegative(),
  sha256: z.string().min(1),
}).strict()
/** Acknowledgement of a staged attachment chunk. */
export type StageAttachmentChunkResponse = z.infer<typeof stageAttachmentChunkResponseSchema>

/** Acknowledgement for an authenticated Feishu card project-publication decision. */
export const projectPublicationCardDecisionResponseSchema = z.object({
  id: z.string().min(1),
  type: z.literal('project_publication_card_decision_ack'),
  ok: z.boolean(),
  state: projectPublicationStateSchema.optional(),
  code: z.string().min(1).optional(),
  toast: z.string().min(1),
}).strict()
/** Acknowledgement of a Feishu card project-publication decision. */
export type ProjectPublicationCardDecisionResponse = z.infer<typeof projectPublicationCardDecisionResponseSchema>

/**
 * Discriminated union schema validating any incoming server response message.
 */
export const ipcServerMessageSchema = z.discriminatedUnion('type', [
  initResponseSchema,
  submitDeliveryResponseSchema,
  stageAttachmentChunkResponseSchema,
  projectPublicationCardDecisionResponseSchema,
  getDeliveryResponseSchema,
  cancelDeliveryResponseSchema,
  getApprovalContextResponseSchema,
  routeCommandResponseSchema,
  authorizeResultResponseSchema,
  syncGroupAudienceResponseSchema,
  settleResultResponseSchema,
  pongResponseSchema,
  errorResponseSchema,
  listInteractionsResponseSchema,
  answerInteractionResponseSchema,
  publicationActionResponseSchema,
  groupBindingChallengeResponseSchema,
  participantVerificationChallengeResponseSchema,
])
/** Accepted server protocol messages. */
export type IpcServerMessage = z.infer<typeof ipcServerMessageSchema>

// --- Sanitization & Helper Functions ---

/**
 * Sanitize error messages to prevent leaking filesystem paths, authorization credentials,
 * or raw runtime internals across the IPC wire.
 *
 * @param err - Raw exception or error value.
 * @returns Redacted safe error message string.
 */
export function sanitizeErrorMessage(err: unknown): string {
  if (!(err instanceof Error)) {
    return 'Internal tenant operation failed'
  }
  const raw = err.message
  return raw
    .replace(/(?:bearer|token|key|password|secret)\s*[:=]\s*\S+/gi, '[REDACTED]')
    .replace(/\/[\w./\\-]+/g, (match) => {
      // Redact absolute system paths
      return match.includes('/Users/') || match.includes('/home/') || match.includes('/root/')
        ? '[PATH]'
        : match
    })
    .slice(0, 500)
}

/**
 * Wrap a promise with a bounded timeout rejection.
 *
 * @param promise - Underlying promise.
 * @param timeoutMs - Bound in milliseconds.
 * @param timeoutError - Error to throw on timeout.
 * @returns Resolved value or timeout rejection.
 */
export async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  timeoutError: Error,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(timeoutError)
      }, timeoutMs)
    })
    return await Promise.race([promise, timeoutPromise])
  } finally {
    clearTimeout(timer)
  }
}

// --- Configuration Interfaces ---

/**
 * Validated configuration options for TenantIpcSession.
 */
export interface TenantIpcSessionConfig {
  /** Expected target tenant runtime identifier. */
  readonly expectedTenantId: string
  /** Optional expected workspace identifier. */
  readonly expectedWorkspaceId?: string | undefined
  /** Handshake deadline in milliseconds. */
  readonly handshakeTimeoutMs?: number | undefined
  /** Individual request operation execution deadline in milliseconds. */
  readonly operationTimeoutMs?: number | undefined
  /** Shutdown and quiescence drain deadline in milliseconds. */
  readonly shutdownTimeoutMs?: number | undefined
  /** Maximum frame ceiling in raw UTF-8 bytes. */
  readonly maxFrameBytes?: number | undefined
  /** Maximum concurrent in-flight operations before rejection. */
  readonly maxActiveOperations?: number | undefined
  /** Maximum write buffer size before awaiting drain backpressure. */
  readonly maxBufferedBytes?: number | undefined
}

/**
 * Validated configuration options for TenantIpcServer.
 * A bound socket and an adopted systemd descriptor are mutually exclusive.
 */
export interface TenantIpcServerConfig extends TenantIpcSessionConfig {
  /** Filesystem path for the AF_UNIX listening socket. Omit when adopting `listeningFd`. */
  readonly socketPath?: string | undefined
  /**
   * Listening descriptor already bound by systemd (`Accept=no`).
   * Requires `releaseOnDisconnect` so the process, not one connection, owns the socket.
   */
  readonly listeningFd?: number | undefined
  /**
   * When true, peer close releases this connection and keeps owned Agent work.
   * Server shutdown still settles that work. The default preserves cancellation on close.
   */
  readonly releaseOnDisconnect?: boolean | undefined
}

/**
 * Read the one listening descriptor systemd passed to this process.
 * The pid and count must name this process; the descriptor must already be a socket.
 * Listen variables are removed after a successful read so child processes do not adopt the descriptor.
 * @returns The listening file descriptor.
 */
export function readSystemdListeningFd(): number {
  const pid = process.env['LISTEN_PID']
  const count = process.env['LISTEN_FDS']
  if (pid !== String(process.pid) || count !== '1') {
    throw new Error('Resident runtime requires exactly one systemd listening socket for this process')
  }
  const fd = 3
  let stat: ReturnType<typeof fstatSync>
  try {
    stat = fstatSync(fd)
  } catch (error) {
    throw new Error('Systemd listening descriptor is not open', { cause: error })
  }
  if (!stat.isSocket()) throw new Error('Systemd listening descriptor is not a socket')
  delete process.env['LISTEN_PID']
  delete process.env['LISTEN_FDS']
  delete process.env['LISTEN_FDNAMES']
  return fd
}

/**
 * Validated configuration options for TenantIpcClient.
 */
export interface TenantIpcClientConfig {
  /** Filesystem path to the tenant AF_UNIX socket. */
  readonly socketPath: string
  /** Ingress process or identifier name. */
  readonly ingressId: string
  /** Expected tenant identifier. */
  readonly targetTenantId: string
  /** Optional corporate workspace identifier. */
  readonly workspaceId?: string | undefined
  /** Socket connection establishment deadline in milliseconds. */
  readonly connectTimeoutMs?: number | undefined
  /** Handshake initialization deadline in milliseconds. */
  readonly handshakeTimeoutMs?: number | undefined
  /** Per-request roundtrip deadline in milliseconds. */
  readonly requestTimeoutMs?: number | undefined
  /** Maximum concurrent pending client requests before backpressure rejection. */
  readonly maxPendingRequests?: number | undefined
  /** Maximum frame ceiling in raw UTF-8 bytes. */
  readonly maxFrameBytes?: number | undefined
  /** Expected socket owner UID (defaults to current process UID). */
  readonly trustedUid?: number | undefined
  /** Expected socket owner GID. */
  readonly trustedGid?: number | undefined
  /** Production systemd socket root; requires trustedUid=0, explicit trustedGid and exact protected modes. */
  readonly systemdSocketRoot?: string | undefined
}

function validatePositiveInt(val: number | undefined, name: string): void {
  if (val !== undefined && (!Number.isSafeInteger(val) || val <= 0)) {
    throw new TypeError(`${name} must be a positive integer, received: ${val}`)
  }
}

/** Rejection issued before a receipt is created, when capacity or roster initialization is busy. */
export class IpcNotAdmittedError extends Error {
  /**
   * @param message - Safe retryable reason; the code prefix stays in the text so bundled entries classify it reliably.
   */
  constructor(message: string) {
    super(message.startsWith('ERR_NOT_ADMITTED:') ? message : `ERR_NOT_ADMITTED: ${message}`)
    this.name = 'IpcNotAdmittedError'
  }
}

/**
 * Whether a submission error is a retryable pre-receipt not-admitted rejection.
 * Process entries bundle the class separately, so the name and code prefix are the classification.
 * @param error - A client or pump failure.
 * @returns Whether ingress should defer and retry without changing durable delivery identity.
 */
export function isNotAdmitted(error: unknown): error is Error {
  if (error instanceof IpcNotAdmittedError) return true
  return error instanceof Error
    && error.name === 'IpcNotAdmittedError'
    && error.message.startsWith('ERR_NOT_ADMITTED:')
}

/**
 * The private route rejected the operation before opening a session.
 * Ingress records the delivery as failed and continues the dispatch pass.
 */
export class IpcAdmissionRejectedError extends Error {
  /**
   * @param message - Safe rejection reason. The code prefix stays in the text.
   */
  constructor(message: string) {
    super(message.startsWith('ERR_ADMISSION_REJECTED:') ? message : `ERR_ADMISSION_REJECTED: ${message}`)
    this.name = 'IpcAdmissionRejectedError'
  }
}

/**
 * Whether a dispatch failure is a private-route rejection rather than a transport crash.
 * Bundled copies are classified by name and prefix.
 * @param error - A client or pump failure.
 * @returns Whether ingress should store a failed delivery and keep serving other work.
 */
export function isAdmissionRejected(error: unknown): boolean {
  if (error instanceof IpcAdmissionRejectedError) return true
  return error instanceof Error
    && error.name === 'IpcAdmissionRejectedError'
    && error.message.startsWith('ERR_ADMISSION_REJECTED:')
}

/**
 * Trusted socket refused the init handshake because its single writer is still active or draining.
 * A later request with this code is not this error: that path stays fail-closed.
 */
export class IpcSecondWriterRefusedError extends Error {
  /**
   * @param message - Server explanation; the code stays in the text so logs remain classifiable.
   */
  constructor(message: string = 'A client is already connected or draining on this tenant runtime socket') {
    super(`ERR_SECOND_WRITER_REFUSED: ${message}`)
    this.name = 'IpcSecondWriterRefusedError'
  }
}

/**
 * Whether this failure is the pre-handshake single-writer refusal.
 * Process entries bundle the class separately, so the name and code prefix are the classification.
 * @param error - A client or pump failure.
 * @returns Whether the caller may retry the init handshake.
 */
export function isSecondWriterRefused(error: unknown): error is Error {
  if (error instanceof IpcSecondWriterRefusedError) return true
  return error instanceof Error
    && error.name === 'IpcSecondWriterRefusedError'
    && error.message.startsWith('ERR_SECOND_WRITER_REFUSED:')
}

/**
 * A dispatch pass may retry when every failure is a pre-handshake writer refusal.
 * @param error - One failure or an aggregate from one ingress pass.
 * @returns Whether the existing dispatch interval can retry without changing durable identity.
 */
export function isRecoverableWriterBusy(error: unknown): boolean {
  if (isSecondWriterRefused(error)) return true
  return error instanceof AggregateError && error.errors.length > 0 && error.errors.every(item => isRecoverableWriterBusy(item))
}

/**
 * A delivery dispatch pass may defer without exiting when every failure is a
 * pre-handshake writer refusal or a typed pre-receipt not-admitted rejection.
 * @param error - One failure or an aggregate from one ingress pass.
 * @returns Whether the existing dispatch interval can defer and retry safely.
 */
export function isRecoverableDispatchBusy(error: unknown): boolean {
  if (isSecondWriterRefused(error) || isNotAdmitted(error)) return true
  return error instanceof AggregateError && error.errors.length > 0 && error.errors.every(item => isRecoverableDispatchBusy(item))
}

function ipcRequestError(code: string, message: string, requestType: string | undefined): Error {
  if (code === 'ERR_NOT_ADMITTED' && requestType === 'submit_delivery') return new IpcNotAdmittedError(message)
  if (code === 'ERR_ADMISSION_REJECTED') return new IpcAdmissionRejectedError(message)
  if (code === 'ERR_SECOND_WRITER_REFUSED' && requestType === 'init') return new IpcSecondWriterRefusedError(message)
  return new Error(`[${code}] ${message}`)
}

// --- Tenant Runtime Handler Contract ---

/**
 * Dispatch handler interface implemented by the tenant runtime service.
 */
export interface TenantRuntimeIpcHandler {
  /** Handle an incoming prompt delivery. */
  handleSubmitDelivery(request: SubmitDeliveryRequest): Promise<SubmitDeliveryResponse>
  /** Accept one bounded raw attachment chunk staged before `submit_delivery`. */
  handleStageAttachmentChunk?(request: StageAttachmentChunkRequest): Promise<StageAttachmentChunkResponse>
  handleProjectPublicationCardDecision?(
    request: ProjectPublicationCardDecisionRequest,
  ): Promise<ProjectPublicationCardDecisionResponse>
  /** Run an owner refresh or revocation without opening a session. */
  handleRouteCommand(request: RouteCommandRequest): Promise<RouteCommandResponse>
  /** Revalidate the grant and audience before a result is sent. */
  handleAuthorizeResult(request: AuthorizeResultRequest): Promise<AuthorizeResultResponse>
  /** Record a fresh authoritative group membership observation from ingress. */
  handleSyncGroupAudience?(request: SyncGroupAudienceRequest): Promise<SyncGroupAudienceResponse>
  /** Record a confirmed or lost platform send. */
  handleSettleResult(request: SettleResultRequest): Promise<SettleResultResponse>
  /** Reconcile delivery status. */
  handleGetDelivery(request: GetDeliveryRequest): Promise<GetDeliveryResponse>
  /** Cancel an in-flight delivery. */
  handleCancelDelivery(request: CancelDeliveryRequest): Promise<CancelDeliveryResponse>
  /** Resolve approval execution context. */
  handleGetApprovalContext(request: GetApprovalContextRequest): Promise<GetApprovalContextResponse>
  /** Notify runtime of client disconnection to trigger drainage. */
  handleClientDisconnected?(): Promise<void>
  /** Return redacted live cards for the operator-bound delivery, when explicitly composed. */
  handleListInteractions?(request: ListInteractionsRequest): Promise<ListInteractionsResponse>
  /** Consume an explicit verified callback for one still-live request. */
  handleAnswerInteraction?(request: AnswerInteractionRequest): Promise<AnswerInteractionResponse>
  /** Handle a Stage 3 widened text publication operation when explicitly configured. */
  handlePublicationAction?(request: PublicationActionRequest): Promise<PublicationActionResponse>
  /** Consume an authenticated Feishu group binding challenge when cloud deployment is enabled. */
  handleGroupBindingChallenge?(request: GroupBindingChallengeRequest): Promise<GroupBindingChallengeResponse>
  /** Consume an authenticated Feishu 1:1 participant verification challenge when cloud deployment is enabled. */
  handleParticipantVerificationChallenge?(
    request: ParticipantVerificationChallengeRequest,
  ): Promise<ParticipantVerificationChallengeResponse>

}

// --- Tenant IPC Session ---

/**
 * Bidirectional stream session for tenant IPC.
 *
 * In production under systemd Accept=yes, wraps connected standardInput/standardOutput socket streams.
 * In local/test adapters, wraps an accepted net.Socket.
 */
export class TenantIpcSession {
  private authenticated = false
  private closing = false
  private closed = false
  private closePromise: Promise<void> | null = null
  /** Settles when stream shutdown reaches quiescence, or rejects if it cannot. */
  readonly done: Promise<void>
  private readonly completion = Promise.withResolvers<void>()
  private readonly lineBuffer: NdjsonLineBuffer
  private handshakeTimer: NodeJS.Timeout | null = null

  private readonly expectedTenantId: string
  private readonly expectedWorkspaceId?: string | undefined
  private readonly handshakeTimeoutMs: number
  private readonly operationTimeoutMs: number
  private readonly shutdownTimeoutMs: number
  private readonly maxFrameBytes: number
  private readonly maxActiveOperations: number
  private readonly maxBufferedBytes: number

  private readonly activeOperations = new Set<Promise<void>>()
  private readonly pendingWrites = new Set<Promise<boolean>>()

  private readonly onDataListener: (chunk: Buffer | string) => void
  private readonly onEndListener: () => void
  private readonly onCloseListener: () => void
  private readonly onErrorListener: (err: Error) => void
  private readonly onWritableCloseListener: () => void
  private readonly onWritableErrorListener: (err: Error) => void

  /**
   * @param readable - Incoming readable stream.
   * @param writable - Outgoing writable stream.
   * @param configOrTenantId - Config options or expected target tenant ID.
   * @param handler - Runtime dispatch handler.
   * @param onClose - Optional callback invoked when session concludes.
   */
  constructor(
    private readonly readable: Readable,
    private readonly writable: Writable,
    configOrTenantId: string | TenantIpcSessionConfig,
    private readonly handler: TenantRuntimeIpcHandler,
    private readonly onClose?: () => void | Promise<void>,
  ) {
    this.done = this.completion.promise
    // Stream events can initiate shutdown before the owning effect awaits done.
    void this.done.catch(() => { /* The owner observes the original completion promise. */ })
    const config: TenantIpcSessionConfig =
      typeof configOrTenantId === 'string'
        ? { expectedTenantId: configOrTenantId }
        : configOrTenantId

    if (!config.expectedTenantId || config.expectedTenantId.trim() === '') {
      throw new TypeError('expectedTenantId must be a non-empty string')
    }
    validatePositiveInt(config.handshakeTimeoutMs, 'handshakeTimeoutMs')
    validatePositiveInt(config.operationTimeoutMs, 'operationTimeoutMs')
    validatePositiveInt(config.shutdownTimeoutMs, 'shutdownTimeoutMs')
    validatePositiveInt(config.maxFrameBytes, 'maxFrameBytes')
    validatePositiveInt(config.maxActiveOperations, 'maxActiveOperations')
    validatePositiveInt(config.maxBufferedBytes, 'maxBufferedBytes')

    this.expectedTenantId = config.expectedTenantId
    this.expectedWorkspaceId = config.expectedWorkspaceId
    this.handshakeTimeoutMs = config.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS
    this.operationTimeoutMs = config.operationTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    this.shutdownTimeoutMs = config.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS
    this.maxFrameBytes = config.maxFrameBytes ?? MAX_FRAME_BYTES
    this.maxActiveOperations = config.maxActiveOperations ?? DEFAULT_MAX_ACTIVE_OPERATIONS
    this.maxBufferedBytes = config.maxBufferedBytes ?? DEFAULT_MAX_BUFFERED_BYTES

    this.lineBuffer = new NdjsonLineBuffer(this.maxFrameBytes)

    this.handshakeTimer = setTimeout(() => {
      if (!this.authenticated && !this.closing) {
        const errFrame: ErrorResponse = {
          id: randomUUID(),
          type: 'error',
          code: 'ERR_HANDSHAKE_TIMEOUT',
          message: 'Handshake initialization timed out',
        }
        void this.writeFrame(errFrame)
        this.requestClose()
      }
    }, this.handshakeTimeoutMs)

    this.onDataListener = (chunk) => {
      this.handleData(chunk)
    }
    this.onEndListener = () => {
      this.requestClose()
    }
    this.onCloseListener = () => {
      this.requestClose()
    }
    this.onErrorListener = () => {
      this.requestClose()
    }
    this.onWritableCloseListener = () => {
      this.requestClose()
    }
    this.onWritableErrorListener = () => {
      this.requestClose()
    }

    this.readable.on('data', this.onDataListener)
    this.readable.on('end', this.onEndListener)
    this.readable.on('close', this.onCloseListener)
    this.readable.on('error', this.onErrorListener)

    this.writable.on('close', this.onWritableCloseListener)
    this.writable.on('error', this.onWritableErrorListener)
    if (this.readable.readableEnded || this.readable.destroyed || this.writable.destroyed) {
      queueMicrotask(() => { this.requestClose() })
    }
  }

  /**
   * Write serialized frame to output stream with bounded backpressure handling.
   */
  private writeFrame(msg: IpcServerMessage): Promise<boolean> {
    if (this.pendingWrites.size >= this.maxActiveOperations) {
      this.requestClose()
      return Promise.resolve(false)
    }
    const write = this.doWriteFrame(msg)
    this.pendingWrites.add(write)
    void write.then(() => this.pendingWrites.delete(write), () => this.pendingWrites.delete(write))
    return write
  }

  private async doWriteFrame(msg: IpcServerMessage): Promise<boolean> {
    if (this.closed || this.writable.destroyed) {
      return false
    }

    const frameStr = `${JSON.stringify(msg)}\n`
    const frameBytes = Buffer.byteLength(frameStr, 'utf8')
    if (frameBytes > this.maxFrameBytes || this.writable.writableLength + frameBytes > this.maxBufferedBytes) {
      this.requestClose()
      return false
    }

    try {
      if (this.writable.write(frameStr)) return true
      const drained = await new Promise<boolean>((resolve) => {
        const finish = (ok: boolean) => {
          clearTimeout(timer)
          this.writable.off('drain', onDrain)
          this.writable.off('error', onFailure)
          this.writable.off('close', onFailure)
          resolve(ok)
        }
        const onDrain = () => { finish(true) }
        const onFailure = () => { finish(false) }
        const timer = setTimeout(onFailure, this.operationTimeoutMs)
        this.writable.once('drain', onDrain)
        this.writable.once('error', onFailure)
        this.writable.once('close', onFailure)
      })
      if (!drained) this.requestClose()
      return drained
    } catch {
      this.requestClose()
      return false
    }
  }

  private handleData(chunk: Buffer | string): void {
    if (this.closing || this.closed) {
      return
    }

    try {
      const rawFrames = this.lineBuffer.push(chunk)
      for (const raw of rawFrames) {
        const parseResult = ipcClientMessageSchema.safeParse(raw)
        if (!parseResult.success) {
          const rawObj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
          const reqId = typeof rawObj['id'] === 'string' ? rawObj['id'] : randomUUID()
          const errFrame: ErrorResponse = {
            id: reqId,
            type: 'error',
            code: 'ERR_MALFORMED_FRAME',
            message: `Invalid wire payload: ${parseResult.error.message}`,
          }
          void this.writeFrame(errFrame)
          continue
        }

        const msg = parseResult.data

        if (!this.authenticated) {
          if (msg.type !== 'init') {
            const errFrame: ErrorResponse = {
              id: msg.id,
              type: 'error',
              code: 'ERR_UNINITIALIZED',
              message: 'First frame must be an init request',
            }
            void this.writeFrame(errFrame)
            this.requestClose()
            return
          }

          if (msg.protocolVersion !== IPC_PROTOCOL_VERSION) {
            const errFrame: ErrorResponse = {
              id: msg.id,
              type: 'error',
              code: 'ERR_PROTOCOL_MISMATCH',
              message: `Expected protocol version ${IPC_PROTOCOL_VERSION}, received ${msg.protocolVersion}`,
            }
            void this.writeFrame(errFrame)
            this.requestClose()
            return
          }

          if (msg.targetTenantId !== this.expectedTenantId) {
            const errFrame: ErrorResponse = {
              id: msg.id,
              type: 'error',
              code: 'ERR_TENANT_MISMATCH',
              message: `Socket belongs to tenant ${this.expectedTenantId}, but request targeted ${msg.targetTenantId}`,
            }
            void this.writeFrame(errFrame)
            this.requestClose()
            return
          }

          if (
            this.expectedWorkspaceId !== undefined &&
            msg.workspaceId !== undefined &&
            msg.workspaceId !== this.expectedWorkspaceId
          ) {
            const errFrame: ErrorResponse = {
              id: msg.id,
              type: 'error',
              code: 'ERR_WORKSPACE_MISMATCH',
              message: `Expected workspace ${this.expectedWorkspaceId}, but request targeted ${msg.workspaceId}`,
            }
            void this.writeFrame(errFrame)
            this.requestClose()
            return
          }

          this.authenticated = true
          if (this.handshakeTimer) {
            clearTimeout(this.handshakeTimer)
            this.handshakeTimer = null
          }
          const ack: InitResponse = {
            id: msg.id,
            type: 'init_ack',
            protocolVersion: IPC_PROTOCOL_VERSION,
            tenantId: this.expectedTenantId,
            ...(this.expectedWorkspaceId ? { workspaceId: this.expectedWorkspaceId } : {}),
            status: 'ready',
          }
          void this.writeFrame(ack)
          continue
        }

        this.routeOperation(msg)
      }
    } catch (err: unknown) {
      const errFrame: ErrorResponse = {
        id: randomUUID(),
        type: 'error',
        code: 'ERR_MALFORMED_FRAME',
        message: err instanceof Error ? err.message : String(err),
      }
      void this.writeFrame(errFrame)
      this.requestClose()
    }
  }

  private routeOperation(msg: IpcClientMessage): void {
    if (this.closing || this.closed) {
      const errFrame: ErrorResponse = {
        id: msg.id,
        type: 'error',
        code: 'ERR_SESSION_CLOSING',
        message: 'Session is closing and no longer admitting operations',
      }
      void this.writeFrame(errFrame)
      return
    }

    if (msg.type === 'ping') {
      const reply: PongResponse = { id: msg.id, type: 'pong' }
      void this.writeFrame(reply)
      return
    }

    if (msg.type === 'init') {
      const ack: InitResponse = {
        id: msg.id,
        type: 'init_ack',
        protocolVersion: IPC_PROTOCOL_VERSION,
        tenantId: this.expectedTenantId,
        ...(this.expectedWorkspaceId ? { workspaceId: this.expectedWorkspaceId } : {}),
        status: 'ready',
      }
      void this.writeFrame(ack)
      return
    }

    if (this.activeOperations.size >= this.maxActiveOperations) {
      const errFrame: ErrorResponse = {
        id: msg.id,
        type: 'error',
        code: 'ERR_CONCURRENCY_LIMIT',
        message: `Maximum active operations limit of ${this.maxActiveOperations} reached`,
      }
      void this.writeFrame(errFrame)
      return
    }

    const opPromise = (async () => {
      try {
        let reply: IpcServerMessage
        const timeoutErr = new Error(`Operation '${msg.type}' timed out after ${this.operationTimeoutMs}ms`)
        switch (msg.type) {
          case 'submit_delivery':
            reply = await withTimeout(this.handler.handleSubmitDelivery(msg), this.operationTimeoutMs, timeoutErr)
            break
          case 'stage_attachment_chunk':
            if (!this.handler.handleStageAttachmentChunk) {
              throw new Error('Attachment staging is not configured on this tenant runtime')
            }
            reply = await withTimeout(this.handler.handleStageAttachmentChunk(msg), this.operationTimeoutMs, timeoutErr)
            break
          case 'project_publication_card_decision':
            if (!this.handler.handleProjectPublicationCardDecision) {
              reply = {
                id: msg.id,
                type: 'project_publication_card_decision_ack',
                ok: false,
                code: 'PHASE_B_UNAVAILABLE',
                toast: '项目发布审批服务未启用。',
              }
              break
            }
            reply = await withTimeout(this.handler.handleProjectPublicationCardDecision(msg), this.operationTimeoutMs, timeoutErr)
            break
          case 'route_command':
            reply = await withTimeout(this.handler.handleRouteCommand(msg), this.operationTimeoutMs, timeoutErr)
            break
          case 'authorize_result':
            reply = await withTimeout(this.handler.handleAuthorizeResult(msg), this.operationTimeoutMs, timeoutErr)
            break
          case 'sync_group_audience':
            if (!this.handler.handleSyncGroupAudience) {
              reply = { id: msg.id, type: 'sync_group_audience_ack', chatId: msg.chatId, accepted: false }
              break
            }
            reply = await withTimeout(this.handler.handleSyncGroupAudience(msg), this.operationTimeoutMs, timeoutErr)
            break
          case 'settle_result':
            reply = await withTimeout(this.handler.handleSettleResult(msg), this.operationTimeoutMs, timeoutErr)
            break
          case 'get_delivery':
            reply = await withTimeout(this.handler.handleGetDelivery(msg), this.operationTimeoutMs, timeoutErr)
            break
          case 'cancel_delivery':
            reply = await withTimeout(this.handler.handleCancelDelivery(msg), this.operationTimeoutMs, timeoutErr)
            break
          case 'list_interactions':
            if (!this.handler.handleListInteractions) throw new Error('Human interactions are not configured')
            reply = await withTimeout(this.handler.handleListInteractions(msg), this.operationTimeoutMs, timeoutErr)
            break
          case 'answer_interaction':
            if (!this.handler.handleAnswerInteraction) throw new Error('Human interactions are not configured')
            reply = await withTimeout(this.handler.handleAnswerInteraction(msg), this.operationTimeoutMs, timeoutErr)
            break
          case 'publication_action':
            if (!this.handler.handlePublicationAction) throw new Error('Stage 3 widened text publication is not configured')
            reply = await withTimeout(this.handler.handlePublicationAction(msg), this.operationTimeoutMs, timeoutErr)
            break
          case 'group_binding_challenge':
            if (!this.handler.handleGroupBindingChallenge) {
              reply = {
                id: msg.id,
                type: 'group_binding_challenge_ack',
                matched: false,
                reason: 'Group binding challenge handler is unavailable',
              }
              break
            }
            reply = await withTimeout(this.handler.handleGroupBindingChallenge(msg), this.operationTimeoutMs, timeoutErr)
            break
          case 'participant_verification_challenge':
            if (!this.handler.handleParticipantVerificationChallenge) {
              reply = {
                id: msg.id,
                type: 'participant_verification_challenge_ack',
                matched: false,
                reason: 'Participant verification challenge handler is unavailable',
              }
              break
            }
            reply = await withTimeout(this.handler.handleParticipantVerificationChallenge(msg), this.operationTimeoutMs, timeoutErr)
            break
          case 'get_approval_context': {
            const rawReply = await withTimeout(this.handler.handleGetApprovalContext(msg), this.operationTimeoutMs, timeoutErr)
            reply = {
              ...rawReply,
              context: null,
            }
            break
          }
        }
        await this.writeFrame(reply)
      } catch (err: unknown) {
        const sanitizedMsg = sanitizeErrorMessage(err)
        const errFrame: ErrorResponse = {
          id: msg.id,
          type: 'error',
          code: isNotAdmitted(err) ? 'ERR_NOT_ADMITTED'
            : isAdmissionRejected(err) || (err instanceof Error && err.name === 'TaskAdmissionError')
              ? 'ERR_ADMISSION_REJECTED'
              : 'ERR_OPERATION_FAILED',
          message: sanitizedMsg,
        }
        await this.writeFrame(errFrame)
      }
    })()

    this.activeOperations.add(opPromise)
    void opPromise.then(
      () => this.activeOperations.delete(opPromise),
      () => this.activeOperations.delete(opPromise),
    )
  }

  /**
   * Idempotent asynchronous teardown of the active stream session.
   * Awaits in-flight handlers and invokes onClose exactly once within bounded deadline.
   */
  close(): Promise<void> {
    if (!this.closePromise) {
      this.closing = true
      // Publish before invoking callbacks, which may re-enter close().
      this.closePromise = Promise.resolve().then(() => this.doClose())
      void this.closePromise.then(this.completion.resolve, this.completion.reject)
    }
    return this.closePromise
  }

  private requestClose(): void {
    void this.close().catch(() => { /* Failure remains available through done and close(). */ })
  }

  private async doClose(): Promise<void> {
    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer)
      this.handshakeTimer = null
    }
    this.readable.removeListener('data', this.onDataListener)
    this.readable.removeListener('end', this.onEndListener)
    // Keep error listeners while the transport is alive, including failed drainage.
    const cancellation = Promise.resolve().then(() => this.onClose?.())
    const operations = Promise.all(Array.from(this.activeOperations))
    try {
      await withTimeout(
        Promise.all([cancellation, operations, Promise.all(this.pendingWrites)]),
        this.shutdownTimeoutMs,
        new Error(`Tenant IPC shutdown did not reach quiescence within ${this.shutdownTimeoutMs}ms`),
      )
    } finally {
      this.closed = true
    }
  }
}

// --- Tenant IPC Server (Local/Test Adapter) ---

/**
 * Unix socket IPC server for a bound path or an adopted systemd listening descriptor.
 * The default close path settles runtime work. `releaseOnDisconnect` releases only the
 * current writer so a later ingress can attach to the same process.
 */
export class TenantIpcServer {
  private server: Server | null = null
  private activeSocket: Socket | null = null
  private activeSession: TenantIpcSession | null = null
  private isDraining = false
  private isClosing = false
  private sessionFailure: Error | null = null
  private disconnectSettled: Promise<void> | undefined
  private readonly sockets = new Set<Socket>()

  private readonly socketPath: string | undefined
  private readonly listeningFd: number | undefined
  private readonly releaseOnDisconnect: boolean
  private readonly config: TenantIpcServerConfig
  private readonly handler: TenantRuntimeIpcHandler

  /**
   * @param socketPathOrConfig - Unix domain socket filesystem path or configuration object.
   * @param expectedTenantId - Target tenant runtime identifier (required if first arg is string).
   * @param handler - Runtime dispatch handler.
   */
  constructor(
    socketPathOrConfig: string | TenantIpcServerConfig,
    expectedTenantId?: string,
    handler?: TenantRuntimeIpcHandler,
  ) {
    if (typeof socketPathOrConfig === 'string') {
      if (!expectedTenantId || expectedTenantId.trim() === '') {
        throw new TypeError('expectedTenantId must be a non-empty string')
      }
      if (!handler) {
        throw new TypeError('handler must be provided')
      }
      this.socketPath = socketPathOrConfig
      this.listeningFd = undefined
      this.releaseOnDisconnect = false
      this.config = {
        socketPath: socketPathOrConfig,
        expectedTenantId,
      }
      this.handler = handler
    } else {
      const path = socketPathOrConfig.socketPath
      const hasPath = typeof path === 'string' && path.trim() !== ''
      const fd = socketPathOrConfig.listeningFd
      const hasFd = fd !== undefined
      if (hasPath === hasFd) throw new TypeError('Tenant IPC server requires exactly one of socketPath or listeningFd')
      if (fd !== undefined && (!Number.isInteger(fd) || fd < 3)) {
        throw new TypeError('listeningFd must be an integer file descriptor >= 3')
      }
      if (hasFd && socketPathOrConfig.releaseOnDisconnect !== true) {
        throw new TypeError('A systemd listening socket requires releaseOnDisconnect')
      }
      if (!socketPathOrConfig.expectedTenantId || socketPathOrConfig.expectedTenantId.trim() === '') {
        throw new TypeError('expectedTenantId must be a non-empty string')
      }
      if (!handler) {
        throw new TypeError('handler must be provided')
      }
      this.socketPath = hasPath ? path : undefined
      this.listeningFd = hasFd ? fd : undefined
      this.releaseOnDisconnect = socketPathOrConfig.releaseOnDisconnect === true
      this.config = socketPathOrConfig
      this.handler = handler
    }
  }

  /**
   * Start listening on the configured Unix domain socket.
   *
   * @returns Resolution once listening.
   */
  listen(): Promise<void> {
    return new Promise((resolve, reject) => {
      const server = createServer((socket) => {
        this.sockets.add(socket)

        socket.once('close', () => {
          this.sockets.delete(socket)
        })

        // Retain writer ownership until drainage finishes: refuse second writer during active or draining state
        if (this.activeSocket !== null || this.isDraining || this.isClosing) {
          // Attach an error listener before writing so an already-closed peer emitting async EPIPE/ECONNRESET
          // on socket.end() is contained without terminating the tenant service or disturbing the active writer.
          socket.on('error', (_err: Error) => {
            socket.destroy()
          })
          if (socket.destroyed || socket.writableEnded) {
            socket.destroy()
            return
          }
          const errFrame: ErrorResponse = {
            id: randomUUID(),
            type: 'error',
            code: 'ERR_SECOND_WRITER_REFUSED',
            message: 'A client is already connected or draining on this tenant runtime socket',
          }
          try {
            socket.end(`${JSON.stringify(errFrame)}\n`)
          } catch (_err) {
            // Peer already closed before refusal frame write; destroy secondary socket only.
            socket.destroy()
          }
          return
        }

        this.activeSocket = socket

        // Resident close releases the writer only. Shutdown sets isClosing first and settles work once.
        const onSessionClose = async () => {
          this.isDraining = true
          if (!this.releaseOnDisconnect || this.isClosing) await this.settleOwnedWork()
        }

        const session = new TenantIpcSession(
          socket, socket, this.config, this.handler, onSessionClose,
        )
        this.activeSession = session
        void session.done.then(() => {
          if (this.activeSession === session) {
            this.activeSocket = null
            this.activeSession = null
            this.isDraining = false
          }
        }, (error: unknown) => {
          this.sessionFailure = error instanceof Error ? error : new Error('Tenant drainage failed')
          // Retain writer ownership permanently after uncertain drainage.
          this.isDraining = true
        })
      })

      let settled = false
      const fail = (error: Error) => {
        if (settled) return
        settled = true
        reject(error)
      }
      const succeed = () => {
        if (settled) return
        settled = true
        resolve()
      }
      server.once('error', fail)
      const onListening = (): void => {
        this.server = server
        if (!this.releaseOnDisconnect || this.socketPath === undefined) {
          succeed()
          return
        }
        const socketPath = this.socketPath
        void fs.chmod(socketPath, 0o660).then(async () => {
          const stat = await fs.stat(socketPath)
          if ((stat.mode & 0o777) !== 0o660) throw new Error('Resident socket mode is not 0660')
          succeed()
        }).catch((error: unknown) => {
          server.close()
          fail(error instanceof Error ? error : new Error('Resident socket protection failed'))
        })
      }
      if (this.listeningFd !== undefined) server.listen({ fd: this.listeningFd }, onListening)
      else if (this.socketPath !== undefined) server.listen(this.socketPath, onListening)
      else fail(new TypeError('Tenant IPC server has no listening endpoint'))
    })
  }

  /**
   * Settle owned runtime work once. A resident peer close does not call this.
   * @returns The shared shutdown; a second caller observes the same completion.
   */
  private settleOwnedWork(): Promise<void> {
    this.disconnectSettled ??= this.handler.handleClientDisconnected?.() ?? Promise.resolve()
    return this.disconnectSettled
  }

  /**
   * Stop the IPC server and close any connected client socket.
   * Resident mode still settles owned work; a peer close does not.
   * @returns Completion after drainage and socket exit.
   */
  async close(): Promise<void> {
    this.isClosing = true
    const settle = this.releaseOnDisconnect ? this.settleOwnedWork() : Promise.resolve()
    try {
      await Promise.all([this.activeSession?.close() ?? Promise.resolve(), settle])
      if (this.sessionFailure) throw this.sessionFailure
    } finally {
      for (const socket of this.sockets) socket.destroy()
      this.sockets.clear()
      if (this.server) {
        const server = this.server
        this.server = null
        await new Promise<void>((resolve, reject) => {
          server.close((error) => { if (error) reject(error); else resolve() })
        })
      }
    }
  }
}

// --- Tenant IPC Client ---

/**
 * Unix socket IPC client used by ingress to communicate with a tenant runtime.
 * Enforces socket path ownership, modes, no-symlink rules, and strict wire correlation.
 */
export class TenantIpcClient {
  private socket: Socket | null = null
  private connectionEpoch = 0
  private connectingPromise: Promise<InitResponse> | null = null

  private readonly socketPath: string
  private readonly config: TenantIpcClientConfig
  private readonly maxPendingRequests: number
  private readonly maxFrameBytes: number
  private readonly requestTimeoutMs: number
  private readonly connectTimeoutMs: number
  private readonly handshakeTimeoutMs: number

  private readonly pendingRequests = new Map<
    string,
    {
      expectedType: string
      requestType: string
      resolve: (msg: IpcServerMessage) => void
      reject: (err: Error) => void
      timer: NodeJS.Timeout
    }
  >()

  /**
   * @param socketPathOrConfig - Unix socket filesystem path or configuration options.
   * @param ingressId - Ingress process or identifier name.
   * @param targetTenantId - Expected tenant identifier.
   */
  constructor(
    socketPathOrConfig: string | TenantIpcClientConfig,
    ingressId?: string,
    targetTenantId?: string,
  ) {
    if (typeof socketPathOrConfig === 'string') {
      if (!ingressId || ingressId.trim() === '') {
        throw new TypeError('ingressId must be a non-empty string')
      }
      if (!targetTenantId || targetTenantId.trim() === '') {
        throw new TypeError('targetTenantId must be a non-empty string')
      }
      this.socketPath = socketPathOrConfig
      this.config = {
        socketPath: socketPathOrConfig,
        ingressId,
        targetTenantId,
      }
    } else {
      if (!socketPathOrConfig.socketPath || socketPathOrConfig.socketPath.trim() === '') {
        throw new TypeError('socketPath must be a non-empty string')
      }
      if (!socketPathOrConfig.ingressId || socketPathOrConfig.ingressId.trim() === '') {
        throw new TypeError('ingressId must be a non-empty string')
      }
      if (!socketPathOrConfig.targetTenantId || socketPathOrConfig.targetTenantId.trim() === '') {
        throw new TypeError('targetTenantId must be a non-empty string')
      }
      this.socketPath = socketPathOrConfig.socketPath
      this.config = socketPathOrConfig
    }

    validatePositiveInt(this.config.connectTimeoutMs, 'connectTimeoutMs')
    validatePositiveInt(this.config.handshakeTimeoutMs, 'handshakeTimeoutMs')
    validatePositiveInt(this.config.requestTimeoutMs, 'requestTimeoutMs')
    validatePositiveInt(this.config.maxPendingRequests, 'maxPendingRequests')
    validatePositiveInt(this.config.maxFrameBytes, 'maxFrameBytes')

    this.connectTimeoutMs = this.config.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS
    this.handshakeTimeoutMs = this.config.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS
    this.requestTimeoutMs = this.config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    this.maxPendingRequests = this.config.maxPendingRequests ?? DEFAULT_MAX_PENDING_REQUESTS
    this.maxFrameBytes = this.config.maxFrameBytes ?? MAX_FRAME_BYTES
  }

  /**
   * Verify socket filesystem permissions and ensure it is not a symlink.
   */
  private async verifySocketPath(): Promise<void> {
    if (this.config.systemdSocketRoot !== undefined) {
      if (this.config.trustedUid !== 0 || this.config.trustedGid === undefined) {
        throw new Error('Systemd IPC requires UID 0 and an explicit group')
      }
      await verifySystemdTenantSocket({ socketPath: this.socketPath, root: this.config.systemdSocketRoot,
        groupId: this.config.trustedGid })
    }
    const stat = await fs.lstat(this.socketPath)
    if (stat.isSymbolicLink()) {
      throw new Error(`Socket path '${this.socketPath}' is a symbolic link; symlinks are rejected for security`)
    }
    if (!stat.isSocket()) {
      throw new Error(`Socket path '${this.socketPath}' is not a Unix domain socket`)
    }

    // Guard against world-writable sockets
    if ((stat.mode & 0o002) !== 0) {
      throw new Error(`Socket path '${this.socketPath}' has insecure world-writable permissions`)
    }

    // Verify owner UID if specified or default to current process UID
    const expectedUid =
      this.config.trustedUid !== undefined
        ? this.config.trustedUid
        : typeof process.getuid === 'function'
          ? process.getuid()
          : undefined

    if (expectedUid !== undefined && stat.uid !== expectedUid) {
      throw new Error(
        `Socket owner UID ${stat.uid} does not match expected trusted UID ${expectedUid}`,
      )
    }

    // Verify group GID if specified
    if (this.config.trustedGid !== undefined && stat.gid !== this.config.trustedGid) {
      throw new Error(
        `Socket group GID ${stat.gid} does not match expected trusted GID ${this.config.trustedGid}`,
      )
    }
  }

  /**
   * Inspect cached transport availability.
   * @returns Whether the transport remains open; connect() owns handshake readiness.
   */
  isConnected(): boolean {
    return this.socket !== null && !this.socket.destroyed
  }

  /**
   * Connect to the tenant socket and execute the initialization handshake.
   * Prevents concurrent connection races and enforces path validation.
   *
   * @returns Initialized response from the tenant runtime.
   */
  async connect(): Promise<InitResponse> {
    if (this.socket && !this.socket.destroyed) {
      throw new Error('TenantIpcClient is already connected')
    }
    if (this.connectingPromise) {
      return this.connectingPromise
    }

    this.connectingPromise = this.doConnect()
    try {
      return await this.connectingPromise
    } finally {
      this.connectingPromise = null
    }
  }

  private async doConnect(): Promise<InitResponse> {
    await this.verifySocketPath()

    const epoch = ++this.connectionEpoch
    const lineBuffer = new NdjsonLineBuffer(this.maxFrameBytes)

    return new Promise<InitResponse>((resolve, reject) => {
      let connectTimer: NodeJS.Timeout | null = null
      let handshakeTimer: NodeJS.Timeout | null = null
      let handshakeSettled = false
      let earlyRefusal: IpcSecondWriterRefusedError | undefined

      const failHandshake = (error: Error) => {
        if (handshakeSettled) return
        handshakeSettled = true
        if (connectTimer) clearTimeout(connectTimer)
        if (handshakeTimer) clearTimeout(handshakeTimer)
        reject(error)
      }

      const socket = createConnection(this.socketPath)

      const cleanupTimers = () => {
        if (connectTimer) clearTimeout(connectTimer)
        if (handshakeTimer) clearTimeout(handshakeTimer)
      }

      connectTimer = setTimeout(() => {
        cleanupTimers()
        socket.destroy()
        reject(new Error(`Connecting to socket '${this.socketPath}' timed out after ${this.connectTimeoutMs}ms`))
      }, this.connectTimeoutMs)

      const onConnectError = (err: Error) => {
        cleanupTimers()
        socket.destroy()
        reject(err)
      }
      socket.once('error', onConnectError)

      socket.once('connect', () => {
        if (this.connectionEpoch !== epoch) {
          socket.destroy()
          return
        }

        if (connectTimer) {
          clearTimeout(connectTimer)
          connectTimer = null
        }
        socket.removeListener('error', onConnectError)
        this.socket = socket

        // Permanent error listener
        socket.on('error', (err) => {
          if (this.connectionEpoch !== epoch) return
          for (const pending of this.pendingRequests.values()) {
            clearTimeout(pending.timer)
            pending.reject(err)
          }
          this.pendingRequests.clear()
        })

        socket.on('data', (data) => {
          if (this.connectionEpoch !== epoch) return
          try {
            const rawFrames = lineBuffer.push(data)
            for (const raw of rawFrames) {
              const parseResult = ipcServerMessageSchema.safeParse(raw)
              if (!parseResult.success) {
                const rawObj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
                const reqId = typeof rawObj['id'] === 'string' ? rawObj['id'] : undefined
                if (reqId) {
                  const pending = this.pendingRequests.get(reqId)
                  if (pending) {
                    this.pendingRequests.delete(reqId)
                    clearTimeout(pending.timer)
                    pending.reject(new Error(`Server sent malformed response: ${parseResult.error.message}`))
                  }
                }
                continue
              }

              const msg = parseResult.data
              const pending = this.pendingRequests.get(msg.id)
              if (pending) {
                this.pendingRequests.delete(msg.id)
                clearTimeout(pending.timer)

                if (msg.type === 'error') {
                  const classified = ipcRequestError(msg.code, msg.message, pending.requestType)
                  if (classified instanceof IpcSecondWriterRefusedError) earlyRefusal = classified
                  pending.reject(classified)
                } else if (msg.type !== pending.expectedType) {
                  pending.reject(
                    new Error(
                      `Correlation mismatch: expected '${pending.expectedType}' for request '${pending.requestType}' (id=${msg.id}), received '${msg.type}'`,
                    ),
                  )
                } else {
                  pending.resolve(msg)
                }
              } else if (msg.type === 'error') {
                const entries = [...this.pendingRequests.values()]
                const beforeHandshake = entries.every(entry => entry.requestType === 'init')
                if (msg.code === 'ERR_SECOND_WRITER_REFUSED' && beforeHandshake) {
                  earlyRefusal = new IpcSecondWriterRefusedError(msg.message)
                }
                const error = msg.code === 'ERR_SECOND_WRITER_REFUSED' && beforeHandshake && earlyRefusal
                  ? earlyRefusal
                  : new Error(`[${msg.code}] ${msg.message}`)
                for (const entry of entries) {
                  clearTimeout(entry.timer)
                  entry.reject(error)
                }
                this.pendingRequests.clear()
                if (entries.length === 0 && earlyRefusal) failHandshake(earlyRefusal)
              }
            }
          } catch (err: unknown) {
            socket.destroy(err instanceof Error ? err : new Error(String(err)))
          }
        })

        socket.on('close', () => {
          if (this.connectionEpoch !== epoch) return
          this.socket = null
          const pending = [...this.pendingRequests.values()]
          this.pendingRequests.clear()
          for (const entry of pending) {
            clearTimeout(entry.timer)
            entry.reject(entry.requestType === 'init' && earlyRefusal ? earlyRefusal : new Error('IPC socket connection closed'))
          }
          if (pending.length === 0 && earlyRefusal) failHandshake(earlyRefusal)
        })

        // Execute init handshake
        const initReq: InitRequest = {
          id: randomUUID(),
          type: 'init',
          protocolVersion: IPC_PROTOCOL_VERSION,
          ingressId: this.config.ingressId,
          targetTenantId: this.config.targetTenantId,
          ...(this.config.workspaceId ? { workspaceId: this.config.workspaceId } : {}),
        }

        handshakeTimer = setTimeout(() => {
          void this.close()
          failHandshake(earlyRefusal ?? new Error(`Handshake with tenant timed out after ${this.handshakeTimeoutMs}ms`))
        }, this.handshakeTimeoutMs)

        this.sendRequest<InitResponse>(initReq, 'init_ack', this.handshakeTimeoutMs)
          .then((ack) => {
            if (ack.protocolVersion !== IPC_PROTOCOL_VERSION || ack.tenantId !== this.config.targetTenantId
              || (this.config.workspaceId !== undefined && ack.workspaceId !== this.config.workspaceId)) {
              throw new Error('Tenant handshake identity mismatch: protocol, tenant or workspace differs')
            }
            if (handshakeSettled) return
            handshakeSettled = true
            cleanupTimers()
            resolve(ack)
          })
          .catch((err: unknown) => {
            void this.close()
            const error = earlyRefusal ?? (err instanceof Error ? err : new Error(String(err)))
            failHandshake(error)
          })
      })
    })
  }

  private sendRequest<T extends IpcServerMessage>(
    request: IpcClientMessage,
    expectedType: string,
    timeoutMs: number = this.requestTimeoutMs,
  ): Promise<T> {
    if (!this.socket || this.socket.destroyed) {
      return Promise.reject(new Error('TenantIpcClient is not connected'))
    }

    if (this.pendingRequests.size >= this.maxPendingRequests) {
      return Promise.reject(
        new Error(`TenantIpcClient maximum pending requests limit (${this.maxPendingRequests}) reached`),
      )
    }

    const frame = `${JSON.stringify(request)}\n`
    if (Buffer.byteLength(frame, 'utf8') > this.maxFrameBytes
      || this.socket.writableLength + Buffer.byteLength(frame, 'utf8') > this.maxFrameBytes) {
      return Promise.reject(new Error('IPC outgoing frame or buffered output exceeds configured limit'))
    }
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(request.id)
        reject(
          new Error(`IPC request '${request.type}' (id=${request.id}) timed out after ${timeoutMs}ms`),
        )
      }, timeoutMs)

      this.pendingRequests.set(request.id, {
        expectedType,
        requestType: request.type,
        resolve: resolve as (msg: IpcServerMessage) => void,
        reject,
        timer,
      })

      this.socket?.write(frame, (err) => {
        if (err) {
          this.pendingRequests.delete(request.id)
          clearTimeout(timer)
          reject(err)
        }
      })
    })
  }

  /**
   * Submit an authenticated delivery to the tenant runtime.
   *
   * @param params - Submission parameters.
   * @param timeoutMs - Optional request timeout.
   * @returns Submission outcome.
   */
  submitDelivery(
    params: {
      readonly deliveryKey: string
      readonly requestId: string
      readonly operatorId: string
      readonly prompt: string
      readonly sessionId: string | null
      readonly clientTimeZone?: string | undefined
      readonly quotedMessageId?: string | undefined
      readonly quotedDeliveryKey?: string | undefined
      readonly groupAudience?: GroupMembershipObservation | undefined
      readonly deploymentGeneration?: number | undefined
      readonly requesterDmChatId?: string | undefined
      readonly conversationHistory?: readonly PublishedConversationTurn[] | undefined
      readonly attachments?: readonly StagedAttachmentRef[] | undefined
    },
    timeoutMs?: number,
  ): Promise<SubmitDeliveryResponse> {
    const req: SubmitDeliveryRequest = {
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
      ...(params.deploymentGeneration !== undefined ? { deploymentGeneration: params.deploymentGeneration } : {}),
      ...(params.requesterDmChatId !== undefined ? { requesterDmChatId: params.requesterDmChatId } : {}),
      ...(params.conversationHistory !== undefined ? { conversationHistory: params.conversationHistory } : {}),
      ...(params.attachments !== undefined ? { attachments: params.attachments } : {}),
    }
    return this.sendRequest<SubmitDeliveryResponse>(req, 'submit_delivery_ack', timeoutMs)
  }

  /**
   * Transfer one bounded raw inbound attachment chunk to the tenant runtime before submitting the delivery.
   *
   * @param params - Validated chunk transfer fields.
   * @returns Acknowledgement indicating whether the attachment is complete.
   */
  stageAttachmentChunk(params: StageAttachmentChunkInput): Promise<StageAttachmentChunkResponse> {
    const req: StageAttachmentChunkRequest = {
      id: randomUUID(),
      type: 'stage_attachment_chunk',
      ...params,
    }
    return this.sendRequest<StageAttachmentChunkResponse>(req, 'stage_attachment_chunk_ack')
  }

  /**
   * Forward an authenticated Feishu interactive card approval decision for a Phase B cloud
   * project publication to the tenant runtime.
   *
   * @param params - Authenticated callback identity, chat metadata, action value, and optional live group observation.
   * @returns Structured decision status and localized toast message.
   */
  projectPublicationCardDecision(params: {
    readonly callbackEventId: string
    readonly appId: string
    readonly tenantId: string
    readonly chatId: string
    readonly chatKind: 'dm' | 'group'
    readonly openMessageId: string
    readonly senderFamily: (typeof identifierFamilies)[number]
    readonly senderId: string
    readonly actionValue: CloudProjectPublicationCardActionValue
    readonly destinationAudience?: GroupMembershipObservation | undefined
  }): Promise<ProjectPublicationCardDecisionResponse> {
    const req: ProjectPublicationCardDecisionRequest = {
      id: randomUUID(),
      type: 'project_publication_card_decision',
      callbackEventId: params.callbackEventId,
      appId: params.appId,
      tenantId: params.tenantId,
      chatId: params.chatId,
      chatKind: params.chatKind,
      openMessageId: params.openMessageId,
      senderFamily: params.senderFamily,
      senderId: params.senderId,
      actionValue: params.actionValue,
      ...(params.destinationAudience !== undefined ? { destinationAudience: params.destinationAudience } : {}),
    }
    return this.sendRequest<ProjectPublicationCardDecisionResponse>(req, 'project_publication_card_decision_ack')
  }

  /**
   * Ask the runtime to refresh or revoke without opening a session.
   * @param params - Delivery identity and the explicit command.
   * @returns The version or rejection. A rejection is also an admission error.
   */
  routeCommand(params: {
    readonly deliveryKey: string
    readonly requestId: string
    readonly operatorId: string
    readonly command: 'refresh' | 'revoke'
  }): Promise<RouteCommandResponse> {
    const req: RouteCommandRequest = { id: randomUUID(), type: 'route_command', ...params }
    return this.sendRequest<RouteCommandResponse>(req, 'route_command_ack')
  }

  /**
   * Revalidate the grant and audience before a result is sent.
   * @param params - Delivery whose result is ready. A null session is a route-command result.
   * @returns Allow, deny, or uncertain. Deny and uncertain must not be sent.
   */
  authorizeResult(params: {
    readonly deliveryKey: string
    readonly sessionId: string | null
    readonly purpose?: 'intake' | 'group_notice' | undefined
    readonly groupAudience?: GroupMembershipObservation | undefined
    readonly requesterDmChatId?: string | undefined
  }): Promise<AuthorizeResultResponse> {
    const req: AuthorizeResultRequest = {
      id: randomUUID(), type: 'authorize_result',
      deliveryKey: params.deliveryKey, sessionId: params.sessionId,
      ...(params.purpose !== undefined ? { purpose: params.purpose } : {}),
      ...(params.groupAudience !== undefined ? { groupAudience: params.groupAudience } : {}),
      ...(params.requesterDmChatId !== undefined ? { requesterDmChatId: params.requesterDmChatId } : {}),
    }
    return this.sendRequest<AuthorizeResultResponse>(req, 'authorize_result_ack')
  }

  /**
   * Forward an authenticated Feishu group binding challenge event to the tenant runtime for atomic verification.
   *
   * @param params - Normalized Feishu group message fields and verified bound-bot mention flag.
   * @returns Whether the challenge matched a pending single-use binding request.
   */
  consumeGroupBindingChallenge(params: {
    readonly provider?: 'feishu' | 'dingtalk' | undefined
    readonly appId: string
    readonly tenantId: string
    readonly chatId: string
    readonly chatType: 'p2p' | 'group'
    readonly sender: GroupBindingChallengeRequest['sender']
    readonly senderIds?: GroupBindingChallengeRequest['senderIds']
    readonly botMentioned: boolean
    readonly text: string
    readonly eventId: string
  }): Promise<GroupBindingChallengeResponse> {
    const req: GroupBindingChallengeRequest = {
      id: randomUUID(),
      type: 'group_binding_challenge',
      ...(params.provider !== undefined ? { provider: params.provider } : {}),
      appId: params.appId,
      tenantId: params.tenantId,
      chatId: params.chatId,
      chatType: params.chatType,
      sender: params.sender,
      ...(params.senderIds !== undefined ? { senderIds: params.senderIds } : {}),
      botMentioned: params.botMentioned,
      text: params.text,
      eventId: params.eventId,
    }
    return this.sendRequest<GroupBindingChallengeResponse>(req, 'group_binding_challenge_ack')
  }

  /**
   * Forward an authenticated Feishu 1:1 private-DM participant verification challenge to the tenant runtime.
   *
   * @param params - Normalized Feishu 1:1 private DM fields carrying a single-use code.
   * @returns Whether the challenge matched a pending participant verification request.
   */
  consumeParticipantVerificationChallenge(params: {
    readonly provider?: 'feishu' | 'dingtalk' | undefined
    readonly appId: string
    readonly tenantId: string
    readonly chatId: string
    readonly chatType: 'p2p' | 'group'
    readonly sender: ParticipantVerificationChallengeRequest['sender']
    readonly senderStaffId?: string | undefined
    readonly senderIds?: ParticipantVerificationChallengeRequest['senderIds']
    readonly text: string
    readonly eventId: string
  }): Promise<ParticipantVerificationChallengeResponse> {
    const req: ParticipantVerificationChallengeRequest = {
      id: randomUUID(),
      type: 'participant_verification_challenge',
      ...(params.provider !== undefined ? { provider: params.provider } : {}),
      appId: params.appId,
      tenantId: params.tenantId,
      chatId: params.chatId,
      chatType: params.chatType,
      sender: params.sender,
      ...(params.senderStaffId !== undefined ? { senderStaffId: params.senderStaffId } : {}),
      ...(params.senderIds !== undefined ? { senderIds: params.senderIds } : {}),
      text: params.text,
      eventId: params.eventId,
    }
    return this.sendRequest<ParticipantVerificationChallengeResponse>(req, 'participant_verification_challenge_ack')
  }

  /**
   * Push a fresh authoritative group membership observation to the tenant runtime.
   * @param params - Registered group chat and fresh platform membership observation.
   * @returns Acknowledgement whether the runtime accepted the observation.
   */
  syncGroupAudience(params: {
    readonly chatId: string
    readonly observation: GroupMembershipObservation
  }): Promise<SyncGroupAudienceResponse> {
    const req: SyncGroupAudienceRequest = { id: randomUUID(), type: 'sync_group_audience', ...params }
    return this.sendRequest<SyncGroupAudienceResponse>(req, 'sync_group_audience_ack')
  }

  /**
   * Record a confirmed platform message id or a lost acknowledgement.
   * @param params - Delivery and the platform outcome.
   * @returns The durable send state.
   */
  settleResult(params: {
    readonly deliveryKey: string
    readonly outcome: 'confirmed' | 'lost'
    readonly messageId: string | null
    readonly purpose?: 'result' | 'group_notice' | undefined
  }): Promise<SettleResultResponse> {
    const req: SettleResultRequest = {
      id: randomUUID(),
      type: 'settle_result',
      deliveryKey: params.deliveryKey,
      outcome: params.outcome,
      messageId: params.messageId,
      ...(params.purpose !== undefined ? { purpose: params.purpose } : {}),
    }
    return this.sendRequest<SettleResultResponse>(req, 'settle_result_ack')
  }

  /**
   * Query delivery status and reconciliation from the tenant runtime.
   *
   * @param deliveryKey - Canonical delivery key.
   * @param sessionId - Optional session ID.
   * @returns Delivery status response.
   */
  getDelivery(deliveryKey: string, sessionId?: string): Promise<GetDeliveryResponse> {
    const req: GetDeliveryRequest = {
      id: randomUUID(),
      type: 'get_delivery',
      deliveryKey,
      sessionId,
    }
    return this.sendRequest<GetDeliveryResponse>(req, 'get_delivery_ack')
  }

  /**
   * Cancel an in-flight delivery in the tenant runtime.
   *
   * @param deliveryKey - Canonical delivery key.
   * @returns Cancellation response.
   */
  cancelDelivery(deliveryKey: string): Promise<CancelDeliveryResponse> {
    const req: CancelDeliveryRequest = {
      id: randomUUID(),
      type: 'cancel_delivery',
      deliveryKey,
    }
    return this.sendRequest<CancelDeliveryResponse>(req, 'cancel_delivery_ack')
  }

  /**
   * Query turn-scoped approval execution context.
   *
   * @param sessionId - Session identifier.
   * @param callId - Tool call identifier.
   * @returns Approval context response.
   */
  getApprovalContext(sessionId: string, callId?: string): Promise<GetApprovalContextResponse> {
    const req: GetApprovalContextRequest = {
      id: randomUUID(),
      type: 'get_approval_context',
      sessionId,
      callId,
    }
    return this.sendRequest<GetApprovalContextResponse>(req, 'get_approval_context_ack')
  }

  /**
   * Poll current human interactions without exposing tool arguments.
   * @param deliveryKey - Current binding-selected delivery.
   * @param operatorId - Administrator-bound operator identity.
   * @returns Redacted live approval and question cards.
   */
  listInteractions(deliveryKey: string, operatorId: string): Promise<ListInteractionsResponse> {
    return this.sendRequest({ id: randomUUID(), type: 'list_interactions', deliveryKey, operatorId }, 'list_interactions_ack')
  }

  /**
   * Submit a verified answer to the current tenant interaction.
   * @param params - Verified callback actor and structured response to a current opaque action.
   * @returns Whether the exact still-live request consumed the answer.
   */
  answerInteraction(params: Omit<AnswerInteractionRequest, 'id' | 'type'>): Promise<AnswerInteractionResponse> {
    return this.sendRequest({ ...params, id: randomUUID(), type: 'answer_interaction' }, 'answer_interaction_ack')
  }

  /**
   * Execute one Stage 3 widened text publication action against the tenant runtime.
   *
   * @param action - Validated Stage 3 publication action payload.
   * @returns Discriminated publication action result.
   */
  async publicationAction(action: PublicationAction): Promise<PublicationActionResult> {
    const ack = await this.sendRequest<PublicationActionResponse>(
      { id: randomUUID(), type: 'publication_action', action },
      'publication_action_ack',
    )
    return ack.result
  }

  /**
   * Send keepalive ping to the tenant runtime.
   *
   * @returns Pong response.
   */
  ping(): Promise<PongResponse> {
    const req: PingRequest = {
      id: randomUUID(),
      type: 'ping',
    }
    return this.sendRequest<PongResponse>(req, 'pong')
  }

  /**
   * Disconnect and close the IPC client, rejecting all pending requests.
   */
  close(): Promise<void> {
    this.connectionEpoch++
    if (this.socket) {
      this.socket.destroy()
      this.socket = null
    }
    for (const pending of this.pendingRequests.values()) {
      clearTimeout(pending.timer)
      pending.reject(new Error('TenantIpcClient closed'))
    }
    this.pendingRequests.clear()
    return Promise.resolve()
  }
}
