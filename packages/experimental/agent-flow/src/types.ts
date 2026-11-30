/**
 * Versioned linear checklist Flow identifiers, schemas, and typed errors.
 *
 * The persisted workflow identifier (`qinghe-application-checklist@1.0.0`) is kept stable for
 * backwards compatibility with existing SQLite run records and step artifact envelopes.
 *
 * @module @deepseek-ai/dsh-experimental-agent-flow/types
 */
import { z } from 'zod'
import { brandString, type Branded } from '@deepseek-ai/dsh-brand'

/** Branded identifier for one durable Qinghe checklist Flow run. */
export type FlowRunId = Branded<'FlowRunId'>

/**
 * Validate and brand a durable Flow run identifier.
 * @param value - Non-empty canonical run identifier.
 * @returns Branded FlowRunId.
 */
export function parseFlowRunId(value: string): FlowRunId {
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed !== value) {
    throw new TypeError('FlowRunId must be a non-empty trimmed string')
  }
  return brandString<FlowRunId>(trimmed)
}

/** Monotonic SQLite domain schema version for `agent_flow`. */
export const FLOW_SCHEMA_VERSION = 1

/** Registered SQLite storage domain name for durable Flow runs and step checkpoints. */
export const FLOW_DOMAIN_NAME = 'agent_flow'

/** Fixed workflow identifier for the M3 linear Qinghe application checklist Flow. */
export const QINGHE_CHECKLIST_WORKFLOW_ID = 'qinghe-application-checklist'

/** Fixed semantic version pinned into every run record and step artifact envelope. */
export const QINGHE_CHECKLIST_WORKFLOW_VERSION = '1.0.0'

/** Fixed linear step sequence. Branching and loops are intentionally absent. */
export const FLOW_STEP_IDS = [
  'snapshot_inventory',
  'requirement_analysis',
  'citation_check',
] as const

/** Step identifier union for the linear Qinghe checklist Flow. */
export type FlowStepId = (typeof FLOW_STEP_IDS)[number]

/** Valid run lifecycle states. Terminal states never reopen or regress. */
export const FLOW_RUN_STATES = [
  'running',
  'completed',
  'failed',
  'revoked',
  'uncertain',
] as const

/** Run lifecycle state union. */
export type FlowRunState = (typeof FLOW_RUN_STATES)[number]

/** Valid step lifecycle states. Terminal states never reopen or regress. */
export const FLOW_STEP_STATES = [
  'pending',
  'running',
  'completed',
  'failed',
  'revoked',
  'uncertain',
] as const

/** Step lifecycle state union. */
export type FlowStepState = (typeof FLOW_STEP_STATES)[number]

/** Side-effect classification guiding crash recovery. */
export const FLOW_SIDE_EFFECT_CLASSES = [
  'read_only',
  'idempotent_local',
  'external_side_effect',
] as const

/** Side-effect class union. */
export type FlowSideEffectClass = (typeof FLOW_SIDE_EFFECT_CLASSES)[number]

/** Side-effect execution state recorded for ambiguous-effect detection. */
export const FLOW_SIDE_EFFECT_STATES = [
  'none',
  'in_flight',
  'committed',
  'uncertain',
] as const

/** Side-effect state union. */
export type FlowSideEffectState = (typeof FLOW_SIDE_EFFECT_STATES)[number]

/** Execution engine used for Step 1 (`requirement_analysis`). */
export const FLOW_EXECUTOR_MODES = ['workflow-engine', 'agent'] as const

/** Executor mode union. */
export type FlowExecutorMode = (typeof FLOW_EXECUTOR_MODES)[number]

/** One canonical file entry captured during Step 0 (`snapshot_inventory`). */
export const snapshotFileEntrySchema = z.object({
  relativePath: z.string().min(1),
  bytes: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  excerpt: z.string(),
  truncated: z.boolean(),
}).strict()

/** One canonical file entry from the read-only pinned snapshot. */
export type SnapshotFileEntry = z.infer<typeof snapshotFileEntrySchema>

/** Durable output of Step 0 (`snapshot_inventory`). */
export const snapshotInventoryResultSchema = z.object({
  projectCode: z.string().min(1),
  projectTitle: z.string().min(1).optional(),
  snapshotVersion: z.string().min(1),
  guidelinesFile: z.string().min(1),
  guidelinesSha256: z.string().regex(/^[0-9a-f]{64}$/),
  fileCount: z.number().int().nonnegative(),
  files: z.array(snapshotFileEntrySchema),
}).strict()

/** Durable output of Step 0 (`snapshot_inventory`). */
export type SnapshotInventoryResult = z.infer<typeof snapshotInventoryResultSchema>

/** One citation claimed by Step 1 (`requirement_analysis`). */
export const claimedCitationSchema = z.object({
  path: z.string().min(1),
  quote: z.string().min(1),
  sha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
}).strict()

/** One claimed citation to be checked deterministically in Step 2. */
export type ClaimedCitation = z.infer<typeof claimedCitationSchema>

/** One checklist item produced by Step 1 (`requirement_analysis`). */
export const checklistItemSchema = z.object({
  id: z.string().min(1),
  requirement: z.string().min(1),
  status: z.enum(['present', 'missing', 'needs_clarification']),
  notes: z.string(),
  citations: z.array(claimedCitationSchema),
}).strict()

/** One checklist item produced by Step 1. */
export type ChecklistItem = z.infer<typeof checklistItemSchema>

/** Structured JSON output of Step 1 (`requirement_analysis`). */
export const requirementAnalysisResultSchema = z.object({
  summary: z.string().min(1),
  items: z.array(checklistItemSchema).min(1),
  missingMaterials: z.array(z.string().min(1)),
}).strict()

/** Structured JSON output of Step 1 (`requirement_analysis`). */
export type RequirementAnalysisResult = z.infer<typeof requirementAnalysisResultSchema>

/** One deterministically verified citation produced by Step 2 (`citation_check`). */
export const verifiedCitationSchema = z.object({
  itemId: z.string().min(1),
  itemIndex: z.number().int().nonnegative().optional(),
  relativePath: z.string().min(1),
  quote: z.string().min(1),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
}).strict()

/** One deterministically verified citation. */
export type VerifiedCitation = z.infer<typeof verifiedCitationSchema>

/** One deterministically rejected citation produced by Step 2 (`citation_check`). */
export const rejectedCitationSchema = z.object({
  itemId: z.string().min(1),
  itemIndex: z.number().int().nonnegative().optional(),
  path: z.string().min(1),
  quote: z.string().min(1),
  reason: z.string().min(1),
}).strict()

/** One deterministically rejected citation with exact failure reason. */
export type RejectedCitation = z.infer<typeof rejectedCitationSchema>

/** Scope marker clarifying that Step 2 verifies verbatim excerpt existence and digests, not factual entailment. */
export const CITATION_VERIFICATION_SCOPE = 'excerpt_existence_only' as const

/** Per-item deterministic grounding outcome values. */
export const ITEM_GROUNDING_STATUSES = [
  'excerpt_verified',
  'ungrounded',
  'citation_rejected',
  'duplicate_id',
] as const

/** Per-item deterministic grounding status union. */
export type ItemGroundingStatus = (typeof ITEM_GROUNDING_STATUSES)[number]

/** Per-item grounding record produced by Step 2 (`citation_check`). */
export const itemGroundingSchema = z.object({
  itemId: z.string().min(1),
  itemIndex: z.number().int().nonnegative().optional(),
  status: z.enum(ITEM_GROUNDING_STATUSES),
  verifiedCitationCount: z.number().int().nonnegative(),
  rejectedCitationCount: z.number().int().nonnegative(),
  reason: z.string().min(1).optional(),
}).strict()

/** Per-item deterministic grounding summary. */
export type ItemGrounding = z.infer<typeof itemGroundingSchema>

/** One `missingMaterials` claim not grounded in any verified excerpt of a missing/clarification item. */
export const unsupportedMissingMaterialSchema = z.object({
  material: z.string().min(1),
  reason: z.string().min(1),
}).strict()

/** Unsupported missing-material claim record. */
export type UnsupportedMissingMaterial = z.infer<typeof unsupportedMissingMaterialSchema>

/** Durable output of Step 2 (`citation_check`). */
export const citationCheckResultSchema = z.object({
  verified: z.boolean(),
  verificationScope: z.literal(CITATION_VERIFICATION_SCOPE).optional(),
  totalCitations: z.number().int().nonnegative(),
  verifiedCitations: z.array(verifiedCitationSchema),
  rejectedCitations: z.array(rejectedCitationSchema),
  itemGroundings: z.array(itemGroundingSchema).optional(),
  unsupportedMissingMaterials: z.array(unsupportedMissingMaterialSchema).optional(),
  renderedMarkdown: z.string().min(1),
}).strict()

/** Durable output of Step 2 (`citation_check`). */
export type CitationCheckResult = z.infer<typeof citationCheckResultSchema>

/** Durable run record persisted in SQLite domain `agent_flow` table `runs`. */
export const flowRunRecordSchema = z.object({
  schemaVersion: z.literal(FLOW_SCHEMA_VERSION),
  runId: z.string().min(1),
  deliveryKey: z.string().min(1),
  taskId: z.string().min(1),
  sessionId: z.string().min(1),
  workflowId: z.literal(QINGHE_CHECKLIST_WORKFLOW_ID),
  workflowVersion: z.literal(QINGHE_CHECKLIST_WORKFLOW_VERSION),
  projectCode: z.string().min(1),
  snapshotVersion: z.string().min(1),
  snapshotPath: z.string().min(1),
  guidelinesFile: z.string().min(1),
  runOutDir: z.string().min(1),
  personKey: z.string().min(1),
  prompt: z.string(),
  state: z.enum(FLOW_RUN_STATES),
  currentStepIndex: z.number().int().min(0).max(FLOW_STEP_IDS.length),
  revision: z.number().int().positive(),
  finalArtifactPath: z.string().min(1).nullable(),
  failureReason: z.string().nullable(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
}).strict()

/** Durable run record stored in SQLite. */
export type FlowRunRecord = z.infer<typeof flowRunRecordSchema>

/** Durable step checkpoint record persisted in SQLite domain `agent_flow` table `steps`. */
export const flowStepRecordSchema = z.object({
  schemaVersion: z.literal(FLOW_SCHEMA_VERSION),
  runId: z.string().min(1),
  stepIndex: z.number().int().min(0).max(FLOW_STEP_IDS.length - 1),
  stepId: z.enum(FLOW_STEP_IDS),
  state: z.enum(FLOW_STEP_STATES),
  attempt: z.number().int().nonnegative(),
  sideEffectClass: z.enum(FLOW_SIDE_EFFECT_CLASSES),
  sideEffectState: z.enum(FLOW_SIDE_EFFECT_STATES),
  inputFingerprint: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
  outputArtifactPath: z.string().min(1).nullable(),
  outputSha256: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
  reusedDurableResult: z.boolean(),
  executorSessionId: z.string().min(1).nullable(),
  revision: z.number().int().positive(),
  startedAt: z.string().min(1).nullable(),
  completedAt: z.string().min(1).nullable(),
  updatedAt: z.string().min(1),
  error: z.string().nullable(),
}).strict()

/** Durable step checkpoint record stored in SQLite. */
export type FlowStepRecord = z.infer<typeof flowStepRecordSchema>

/** On-disk durable step artifact envelope written atomically before SQLite checkpoint commit. */
export const flowStepArtifactEnvelopeSchema = z.object({
  schemaVersion: z.literal(FLOW_SCHEMA_VERSION),
  runId: z.string().min(1),
  workflowId: z.literal(QINGHE_CHECKLIST_WORKFLOW_ID),
  workflowVersion: z.literal(QINGHE_CHECKLIST_WORKFLOW_VERSION),
  snapshotVersion: z.string().min(1),
  stepIndex: z.number().int().min(0).max(FLOW_STEP_IDS.length - 1),
  stepId: z.enum(FLOW_STEP_IDS),
  inputFingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  payloadSha256: z.string().regex(/^[0-9a-f]{64}$/),
  executorSessionId: z.string().min(1).nullable(),
  writtenAt: z.string().min(1),
  payload: z.unknown(),
}).strict()

/** On-disk durable step artifact envelope. */
export type FlowStepArtifactEnvelope = z.infer<typeof flowStepArtifactEnvelopeSchema>

/** Error thrown when grant verification fails before or during a Flow step. */
export class FlowAccessRevokedError extends Error {
  override readonly name = 'FlowAccessRevokedError'

  static override [Symbol.hasInstance](value: unknown): boolean {
    return value instanceof Error && value.name === 'FlowAccessRevokedError'
  }
}

/** Error thrown when an operation attempts a non-monotonic SQLite state transition. */
export class FlowStateTransitionError extends Error {
  override readonly name = 'FlowStateTransitionError'

  static override [Symbol.hasInstance](value: unknown): boolean {
    return value instanceof Error && value.name === 'FlowStateTransitionError'
  }
}

/** Error thrown when a path escapes the pinned snapshot/guidelines read or runOut write fence. */
export class FlowPathDeniedError extends Error {
  override readonly name = 'FlowPathDeniedError'

  static override [Symbol.hasInstance](value: unknown): boolean {
    return value instanceof Error && value.name === 'FlowPathDeniedError'
  }
}

/** Error thrown when crash recovery encounters an ambiguous external side effect. */
export class FlowUncertainSideEffectError extends Error {
  override readonly name = 'FlowUncertainSideEffectError'

  static override [Symbol.hasInstance](value: unknown): boolean {
    return value instanceof Error && value.name === 'FlowUncertainSideEffectError'
  }
}

/** Error thrown when pinned workflow or snapshot versions do not match live manifest state. */
export class FlowVersionMismatchError extends Error {
  override readonly name = 'FlowVersionMismatchError'

  static override [Symbol.hasInstance](value: unknown): boolean {
    return value instanceof Error && value.name === 'FlowVersionMismatchError'
  }
}
