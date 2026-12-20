/**
 * Unified disclosure policy enforcement and digest-bound immutable handoff export builder.
 *
 * Enforces one server-side disclosure policy across:
 * - `project_asset_push` vault uploads
 * - handoff export packages (routed through existing `CloudProjectPublicationService` manager review —
 *   never creating a duplicate approval inbox!)
 * - direct publication
 * - employee attachments
 * - derived content
 *
 * Key invariants:
 * - Personal-connector outputs obtained before collaboration are unconditionally blocked across
 *   all five routes (never relying on warnings or secret scanning alone).
 * - Locally modified continuation artifacts returning through `project_asset_push` or any sharing
 *   route require renewed publication review matching the exact modified content digest, EVEN WHEN
 *   the destination audience is unchanged.
 * - Restricted sources retain their audience ceiling unless an eligible release is explicitly approved.
 * - Handoff exports strip credentials, personal-connector raw outputs, and private local paths,
 *   produce an immutable SHA-256 `exportDigest` redaction preview before confirmation, reject
 *   changed digest or destination on commit/approval, support cancellation and redacted audit logs,
 *   and reauthorize recipient + live source readability before delivery and on every read.
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu
 */

import { createHash } from 'node:crypto'
import { z } from 'zod'
import { publicationAudienceScopeSchema, type PublicationAudienceScope } from './cloud-org-schema.ts'

/** Routes governed by the unified disclosure policy. */
export const disclosureRouteSchema = z.enum([
  'project_asset_push',
  'handoff_export',
  'direct_publication',
  'employee_attachment',
  'derived_content',
])

/** Route tag for unified disclosure enforcement. */
export type DisclosureRoute = z.infer<typeof disclosureRouteSchema>

/** Source origin classification attached to content crossing a sharing or upload route. */
export const disclosureOriginSchema = z.enum([
  'project_vault',
  'local_authored',
  'continuation_artifact',
  'personal_connector',
  'published_employee_output',
  'derived_mixed',
])

/** Origin classification tag. */
export type DisclosureOrigin = z.infer<typeof disclosureOriginSchema>

/** One source project and audience scope restriction contributing to shared content. */
export const disclosureSourceOriginSchema = z.object({
  projectCode: z.string().trim().min(1).max(64),
  audienceScope: publicationAudienceScopeSchema,
}).strict()

/** Parsed source project and audience scope restriction. */
export type DisclosureSourceOrigin = z.infer<typeof disclosureSourceOriginSchema>

/** Structured disclosure metadata submitted by a caller or carried by an artifact. */
export const disclosureMetadataSchema = z.object({
  /** Primary origin classification of the content. */
  origin: disclosureOriginSchema,
  /** True when any contributing source came from a personal connector (including pre-collaboration). */
  containsPersonalConnectorOutput: z.boolean().default(false),
  /** True when the content originated as a continuation artifact and was locally modified. */
  locallyModifiedContinuation: z.boolean().default(false),
  /** Original source audience ceiling restricting onward sharing unless explicitly approved. */
  sourceAudienceScope: publicationAudienceScopeSchema.optional(),
  /** Source project and audience scope origins contributing to this content. */
  sourceOrigins: z.array(disclosureSourceOriginSchema).max(64).optional(),
  /** Source asset/task/artifact SHA-256 digests referenced by this content. */
  sourceDigests: z.array(z.string().regex(/^[0-9a-f]{64}$/)).default([]),
  /** Optional renewed publication/review ID explicitly approving this exact content digest. */
  renewedReviewApprovalId: z.string().min(1).max(128).optional(),
  /** Exact SHA-256 digest bound to `renewedReviewApprovalId` (verified server-side). */
  renewedReviewBoundDigest: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  /** Explicit audience release approval ID when sharing beyond `sourceAudienceScope` or changing project. */
  explicitReleaseApprovalId: z.string().min(1).max(128).optional(),
  /** Additional explicit release approval IDs when mixed/derived content spans multiple restricted source projects. */
  explicitReleaseApprovalIds: z.array(z.string().min(1).max(128)).max(64).optional(),
}).strict()

/** Parsed disclosure metadata. */
export type DisclosureMetadata = z.infer<typeof disclosureMetadataSchema>

/** Structured denial codes returned by {@link evaluateDisclosurePolicy}. */
export type DisclosureDenialCode =
  | 'PERSONAL_CONNECTOR_OUTPUT_BLOCKED'
  | 'RENEWED_PUBLICATION_REVIEW_REQUIRED'
  | 'AUDIENCE_ESCALATION_BLOCKED'
  | 'UNVERIFIABLE_SOURCE_DIGEST'

/** Input to {@link evaluateDisclosurePolicy}. */
export interface DisclosureEvaluationInput {
  readonly route: DisclosureRoute
  readonly contentDigest: string
  readonly destinationAudienceScope: PublicationAudienceScope
  /** Target project code receiving this content (required to detect cross-project transfers). */
  readonly destinationProjectCode?: string | undefined
  /**
   * Source project currently submitting a `handoff_export` preview for that source project's
   * designated manager approval (still enforces scope widening and third-project origins).
   */
  readonly pendingHandoffSourceProjectCode?: string | undefined
  readonly metadata: DisclosureMetadata
  /**
   * Optional server-side verifier proving `renewedReviewApprovalId` is an active approved
   * manager review bound to `(contentDigest, destinationProjectCode, destinationAudienceScope)`.
   */
  readonly verifyRenewedReviewApproval?: (
    approvalId: string,
    contentDigest: string,
    destinationScope?: PublicationAudienceScope,
    destinationProjectCode?: string,
  ) => boolean
  /**
   * Optional server-side verifier proving an explicit release approval ID is an active approved
   * live source-project manager release bound to `(sourceProjectCode, contentDigest, destinationProjectCode, destinationAudienceScope)`.
   */
  readonly verifyExplicitReleaseApproval?: (
    approvalId: string,
    contentDigest: string,
    destinationScope: PublicationAudienceScope,
    sourceProjectCode?: string,
    destinationProjectCode?: string,
  ) => boolean
}

/** Allow/deny verdict from {@link evaluateDisclosurePolicy}. */
export type DisclosureDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly code: DisclosureDenialCode; readonly reason: string }

const AUDIENCE_RANK: Record<PublicationAudienceScope, number> = {
  narrow: 1,
  project_members: 2,
  organization_wide: 3,
}

/**
 * Deduplicate disclosure source origins by `projectCode`, retaining the narrowest audience scope
 * recorded for each distinct origin project.
 *
 * @param origins - Contributing `(projectCode, audienceScope)` pairs.
 * @returns Deterministically sorted deduplicated source origins.
 */
export function mergeDisclosureSourceOrigins(
  origins: readonly DisclosureSourceOrigin[],
): readonly DisclosureSourceOrigin[] {
  const byProject = new Map<string, PublicationAudienceScope>()
  for (const item of origins) {
    const code = item.projectCode.trim()
    if (code.length === 0) continue
    const existing = byProject.get(code)
    if (existing === undefined || AUDIENCE_RANK[item.audienceScope] < AUDIENCE_RANK[existing]) {
      byProject.set(code, item.audienceScope)
    }
  }
  return [...byProject.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([projectCode, audienceScope]) => ({ projectCode, audienceScope }))
}

/**
 * Evaluate the unified disclosure policy BEFORE upload, publication, attachment, or handoff.
 * Fails closed without relying on warnings or secret scanning alone.
 *
 * @param input - Route, exact content digest, destination project & audience, metadata, and live approval verifiers.
 * @returns Structured allow/deny decision.
 */
export function evaluateDisclosurePolicy(input: DisclosureEvaluationInput): DisclosureDecision {
  if (!/^[0-9a-f]{64}$/.test(input.contentDigest)) {
    return {
      allowed: false,
      code: 'UNVERIFIABLE_SOURCE_DIGEST',
      reason: 'Content requires a verified SHA-256 digest before crossing a sharing route',
    }
  }

  // 1. Personal-connector outputs (including those obtained before collaboration) are strictly blocked everywhere.
  if (input.metadata.origin === 'personal_connector' || input.metadata.containsPersonalConnectorOutput) {
    return {
      allowed: false,
      code: 'PERSONAL_CONNECTOR_OUTPUT_BLOCKED',
      reason: `Personal-connector output cannot cross '${input.route}'`,
    }
  }

  // 2. Locally modified continuation artifacts ALWAYS require renewed publication review matching exact digest,
  //    even when the destination audience is unchanged!
  if (input.metadata.locallyModifiedContinuation) {
    const approvalId = input.metadata.renewedReviewApprovalId
    const boundDigest = input.metadata.renewedReviewBoundDigest
    const digestMatches = boundDigest === input.contentDigest
    const verified = approvalId !== undefined
      && digestMatches
      && (input.verifyRenewedReviewApproval === undefined
        ? false
        : input.verifyRenewedReviewApproval(
          approvalId,
          input.contentDigest,
          input.destinationAudienceScope,
          input.destinationProjectCode,
        ))
    if (!verified) {
      return {
        allowed: false,
        code: 'RENEWED_PUBLICATION_REVIEW_REQUIRED',
        reason: `Locally modified continuation artifact requires a renewed manager publication review bound to digest '${input.contentDigest.slice(0, 12)}…' before crossing '${input.route}'`,
      }
    }
  }

  // 3. Restricted source audience and project limits persist unless each restricted source project's
  //    live designated manager explicitly approves release bound to digest, destination project, and scope.
  const candidateReleaseIds = [...new Set([
    ...(input.metadata.explicitReleaseApprovalId !== undefined && input.metadata.explicitReleaseApprovalId.trim().length > 0
      ? [input.metadata.explicitReleaseApprovalId.trim()]
      : []),
    ...(input.metadata.explicitReleaseApprovalIds ?? [])
      .map(id => id.trim())
      .filter(id => id.length > 0),
  ])]
  const verifyExplicit = input.verifyExplicitReleaseApproval
  const verifyReleaseForSource = (sourceProjectCode: string | undefined): boolean => {
    if (candidateReleaseIds.length === 0 || verifyExplicit === undefined) {
      return false
    }
    return candidateReleaseIds.some(releaseId => verifyExplicit(
      releaseId,
      input.contentDigest,
      input.destinationAudienceScope,
      sourceProjectCode,
      input.destinationProjectCode,
    ))
  }

  const dstRank = AUDIENCE_RANK[input.destinationAudienceScope]
  const mergedOrigins = mergeDisclosureSourceOrigins(input.metadata.sourceOrigins ?? [])
  if (mergedOrigins.length > 0) {
    let narrowestOriginRank = Number.POSITIVE_INFINITY
    for (const origin of mergedOrigins) {
      const srcRank = AUDIENCE_RANK[origin.audienceScope]
      if (srcRank < narrowestOriginRank) narrowestOriginRank = srcRank
      const widensScope = dstRank > srcRank
      const isPendingOwnHandoffSource = input.route === 'handoff_export'
        && input.pendingHandoffSourceProjectCode !== undefined
        && origin.projectCode === input.pendingHandoffSourceProjectCode
      const changesProject = !isPendingOwnHandoffSource
        && input.destinationProjectCode !== undefined
        && origin.projectCode !== input.destinationProjectCode
        && origin.audienceScope !== 'organization_wide'
      if (widensScope || changesProject) {
        if (!verifyReleaseForSource(origin.projectCode)) {
          if (changesProject) {
            return {
              allowed: false,
              code: 'AUDIENCE_ESCALATION_BLOCKED',
              reason: `Cannot transfer restricted '${origin.audienceScope}' content from project '${origin.projectCode}' to project '${input.destinationProjectCode}' ('${input.destinationAudienceScope}') on '${input.route}' without an active source-project manager explicit release`,
            }
          }
          return {
            allowed: false,
            code: 'AUDIENCE_ESCALATION_BLOCKED',
            reason: `Cannot widen restricted '${origin.audienceScope}' content from project '${origin.projectCode}' to '${input.destinationAudienceScope}' on '${input.route}' without an approved explicit release`,
          }
        }
      }
    }
    if (
      input.metadata.sourceAudienceScope !== undefined
      && AUDIENCE_RANK[input.metadata.sourceAudienceScope] < narrowestOriginRank
      && dstRank > AUDIENCE_RANK[input.metadata.sourceAudienceScope]
    ) {
      const fallbackSourceProject = input.route === 'handoff_export' && input.pendingHandoffSourceProjectCode !== undefined
        ? input.pendingHandoffSourceProjectCode
        : input.destinationProjectCode
      if (!verifyReleaseForSource(fallbackSourceProject)) {
        return {
          allowed: false,
          code: 'AUDIENCE_ESCALATION_BLOCKED',
          reason: `Cannot widen restricted '${input.metadata.sourceAudienceScope}' content to '${input.destinationAudienceScope}' on '${input.route}' without an approved explicit release`,
        }
      }
    }
  } else if (input.metadata.sourceAudienceScope !== undefined) {
    const srcRank = AUDIENCE_RANK[input.metadata.sourceAudienceScope]
    if (dstRank > srcRank) {
      const fallbackSourceProject = input.route === 'handoff_export' && input.pendingHandoffSourceProjectCode !== undefined
        ? input.pendingHandoffSourceProjectCode
        : input.destinationProjectCode
      if (!verifyReleaseForSource(fallbackSourceProject)) {
        return {
          allowed: false,
          code: 'AUDIENCE_ESCALATION_BLOCKED',
          reason: `Cannot widen restricted '${input.metadata.sourceAudienceScope}' content to '${input.destinationAudienceScope}' on '${input.route}' without an approved explicit release`,
        }
      }
    }
  }

  return { allowed: true }
}

/** One deliverable entry inside an immutable handoff export package. */
export const handoffDeliverableItemSchema = z.object({
  relativePath: z.string().min(1).max(256),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  byteLength: z.number().int().nonnegative(),
  mediaType: z.string().min(1).max(128),
  origin: disclosureOriginSchema,
  containsPersonalConnectorOutput: z.boolean().default(false),
  locallyModifiedContinuation: z.boolean().default(false),
}).strict()

/** Parsed handoff deliverable item. */
export type HandoffDeliverableItem = z.infer<typeof handoffDeliverableItemSchema>

/** One citation reference inside an immutable handoff export package. */
export const handoffCitationItemSchema = z.object({
  sourcePath: z.string().min(1).max(256),
  sourceDigest: z.string().regex(/^[0-9a-f]{64}$/),
  excerpt: z.string().max(2000),
}).strict()

/** Parsed handoff citation item. */
export type HandoffCitationItem = z.infer<typeof handoffCitationItemSchema>

/** Immutable handoff export package persisted after redaction preview and bound to `exportDigest`. */
export const handoffExportPackageSchema = z.object({
  handoffId: z.string().min(1).max(128),
  tenantId: z.string().min(1).max(128),
  sourceProjectCode: z.string().min(1).max(128),
  destinationProjectCode: z.string().min(1).max(128),
  destinationAudienceScope: publicationAudienceScopeSchema,
  authorMemberId: z.string().min(1).max(128),
  authorDeviceId: z.string().min(1).max(128),
  /** Redacted summary safe for recipient & manager review. */
  approvedSummary: z.string().max(16_000),
  selectedDeliverables: z.array(handoffDeliverableItemSchema),
  permittedCitations: z.array(handoffCitationItemSchema),
  /** Redaction preview metadata documenting stripped items without exposing secret values. */
  redactionPreview: z.object({
    strippedCredentialMatches: z.number().int().nonnegative(),
    strippedPrivateLocalPaths: z.number().int().nonnegative(),
    strippedPersonalConnectorItems: z.number().int().nonnegative(),
    redactedFieldLabels: z.array(z.string().min(1).max(128)),
  }).strict(),
  /** Canonical SHA-256 digest binding summary, deliverables, citations, and exact destination. */
  exportDigest: z.string().regex(/^[0-9a-f]{64}$/),
  /** Linked approval record ID in the existing `CloudProjectPublicationService` manager inbox. */
  linkedPublicationId: z.string().min(1).max(128).nullable(),
  status: z.enum(['preview', 'pending_review', 'approved', 'delivered', 'cancelled', 'rejected']),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  cancelledAt: z.iso.datetime().nullable(),
  cancelledByMemberId: z.string().min(1).max(128).nullable(),
  deliveredAt: z.iso.datetime().nullable(),
}).strict()

/** Persisted immutable handoff export package. */
export type HandoffExportPackage = z.infer<typeof handoffExportPackageSchema>

/** Redacted audit log entry for handoff lifecycle operations (never stores secret payloads). */
export const handoffAuditEntrySchema = z.object({
  seq: z.number().int().positive(),
  handoffId: z.string().min(1).max(128),
  tenantId: z.string().min(1).max(128),
  sourceProjectCode: z.string().min(1).max(128),
  destinationProjectCode: z.string().min(1).max(128),
  action: z.enum(['preview', 'submit', 'approve', 'reject', 'deliver', 'cancel', 'read_denied', 'read_allowed']),
  actorMemberId: z.string().min(1).max(128),
  exportDigest: z.string().regex(/^[0-9a-f]{64}$/),
  outcome: z.enum(['ok', 'denied']),
  reasonCode: z.string().max(128).nullable(),
  at: z.iso.datetime(),
}).strict()

/** Parsed handoff audit entry. */
export type HandoffAuditEntry = z.infer<typeof handoffAuditEntrySchema>

const CREDENTIAL_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{12,}\b/g,
  /\bdsh-dev\.[0-9a-f-]{36}\.[A-Za-z0-9_-]{12,}\b/g,
  /\bBearer\s+[a-z0-9._-]{16,}\b/gi,
  /\b(?:DEEPSEEK_API_KEY|FEISHU_APP_SECRET|API_KEY|ACCESS_TOKEN|REFRESH_TOKEN)\s*=\s*[^\s,;'"`]+/gi,
]

const PRIVATE_PATH_PATTERNS: readonly RegExp[] = [
  /\/Users\/[A-Za-z0-9._-]+\/[^\s"'`)\]]+/g,
  /\/home\/[A-Za-z0-9._-]+\/[^\s"'`)\]]+/g,
  /\/var\/folders\/[^\s"'`)\]]+/g,
  /[A-Za-z]:\\Users\\[A-Za-z0-9._-]+\\[^\s"'`)\]]+/g,
]

/**
 * Strip credentials and private local machine paths from text for a handoff redaction preview.
 *
 * @param rawText - Untrusted input summary or citation excerpt.
 * @returns Redacted text plus counts of stripped credentials and local paths.
 */
export function redactHandoffText(rawText: string): {
  readonly redacted: string
  readonly strippedCredentialMatches: number
  readonly strippedPrivateLocalPaths: number
} {
  let out = rawText
  let strippedCredentialMatches = 0
  let strippedPrivateLocalPaths = 0
  for (const pattern of CREDENTIAL_PATTERNS) {
    out = out.replace(pattern, () => {
      strippedCredentialMatches += 1
      return '[REDACTED_CREDENTIAL]'
    })
  }
  for (const pattern of PRIVATE_PATH_PATTERNS) {
    out = out.replace(pattern, () => {
      strippedPrivateLocalPaths += 1
      return '[REDACTED_LOCAL_PATH]'
    })
  }
  return { redacted: out, strippedCredentialMatches, strippedPrivateLocalPaths }
}

/**
 * Compute the canonical SHA-256 `exportDigest` binding a handoff package's summary, deliverables,
 * citations, source project, destination project, and destination audience scope.
 *
 * @param fields - Exact handoff package fields to bind.
 * @returns Lowercase hex SHA-256 digest.
 */
export function computeHandoffExportDigest(fields: {
  readonly tenantId: string
  readonly sourceProjectCode: string
  readonly destinationProjectCode: string
  readonly destinationAudienceScope: PublicationAudienceScope
  readonly approvedSummary: string
  readonly selectedDeliverables: readonly HandoffDeliverableItem[]
  readonly permittedCitations: readonly HandoffCitationItem[]
}): string {
  const canonical = JSON.stringify({
    tenantId: fields.tenantId,
    sourceProjectCode: fields.sourceProjectCode,
    destinationProjectCode: fields.destinationProjectCode,
    destinationAudienceScope: fields.destinationAudienceScope,
    approvedSummary: fields.approvedSummary,
    selectedDeliverables: [...fields.selectedDeliverables]
      .sort((a, b) => a.relativePath.localeCompare(b.relativePath))
      .map(d => ({ relativePath: d.relativePath, sha256: d.sha256, byteLength: d.byteLength, mediaType: d.mediaType })),
    permittedCitations: [...fields.permittedCitations]
      .sort((a, b) => `${a.sourcePath}:${a.sourceDigest}`.localeCompare(`${b.sourcePath}:${b.sourceDigest}`))
      .map(c => ({ sourcePath: c.sourcePath, sourceDigest: c.sourceDigest, excerpt: c.excerpt })),
  })
  return createHash('sha256').update(canonical).digest('hex')
}

/**
 * Construct a digest-bound redaction preview for a candidate handoff export.
 * Rejects personal-connector deliverables outright; strips credentials and private local paths
 * from summary and citation excerpts so the user and designated manager review exact redacted bytes.
 *
 * @param input - Candidate handoff export fields.
 * @returns Immutable preview package (or structured disclosure denial).
 */
export function buildHandoffExportPreview(input: {
  readonly handoffId: string
  readonly tenantId: string
  readonly sourceProjectCode: string
  readonly destinationProjectCode: string
  readonly destinationAudienceScope: PublicationAudienceScope
  readonly authorMemberId: string
  readonly authorDeviceId: string
  readonly rawSummary: string
  readonly selectedDeliverables: readonly HandoffDeliverableItem[]
  readonly permittedCitations: readonly HandoffCitationItem[]
  readonly rawPersonalConnectorSnippets?: readonly string[] | undefined
  readonly sourceAudienceScope?: PublicationAudienceScope | undefined
  readonly sourceOrigins?: readonly DisclosureSourceOrigin[] | undefined
  readonly explicitReleaseApprovalId?: string | undefined
  readonly explicitReleaseApprovalIds?: readonly string[] | undefined
  readonly nowIso: string
  readonly verifyRenewedReviewApproval?: (
    approvalId: string,
    contentDigest: string,
    destinationScope?: PublicationAudienceScope,
    destinationProjectCode?: string,
  ) => boolean
  readonly verifyExplicitReleaseApproval?: (
    approvalId: string,
    contentDigest: string,
    destinationScope: PublicationAudienceScope,
    sourceProjectCode?: string,
    destinationProjectCode?: string,
  ) => boolean
  readonly renewedReviewApprovalId?: string | undefined
}):
  | { readonly ok: true; readonly pkg: HandoffExportPackage }
  | { readonly ok: false; readonly code: DisclosureDenialCode; readonly reason: string } {
  // Personal-connector raw outputs are unconditionally blocked across handoff exports and must never be transmitted.
  const personalSnippets = (input.rawPersonalConnectorSnippets ?? [])
    .map(snippet => snippet.trim())
    .filter(snippet => snippet.length > 0)
  if (personalSnippets.length > 0) {
    return {
      ok: false,
      code: 'PERSONAL_CONNECTOR_OUTPUT_BLOCKED',
      reason: 'Personal-connector output cannot cross \'handoff_export\' or be transmitted to the Linux resident',
    }
  }

  // Reject ANY personal-connector deliverable, locally modified continuation lacking renewed review,
  // or restricted-source audience widening / third-project transfer without explicit release approval.
  for (const item of input.selectedDeliverables) {
    const check = evaluateDisclosurePolicy({
      route: 'handoff_export',
      contentDigest: item.sha256,
      destinationProjectCode: input.destinationProjectCode,
      pendingHandoffSourceProjectCode: input.sourceProjectCode,
      destinationAudienceScope: input.destinationAudienceScope,
      metadata: {
        origin: item.origin,
        containsPersonalConnectorOutput: item.containsPersonalConnectorOutput,
        locallyModifiedContinuation: item.locallyModifiedContinuation,
        ...(input.sourceAudienceScope !== undefined ? { sourceAudienceScope: input.sourceAudienceScope } : {}),
        ...(input.sourceOrigins !== undefined && input.sourceOrigins.length > 0 ? { sourceOrigins: [...input.sourceOrigins] } : {}),
        ...(input.explicitReleaseApprovalId !== undefined ? { explicitReleaseApprovalId: input.explicitReleaseApprovalId } : {}),
        ...(input.explicitReleaseApprovalIds !== undefined && input.explicitReleaseApprovalIds.length > 0
          ? { explicitReleaseApprovalIds: [...input.explicitReleaseApprovalIds] }
          : {}),
        sourceDigests: [item.sha256],
        ...(input.renewedReviewApprovalId !== undefined
          ? {
            renewedReviewApprovalId: input.renewedReviewApprovalId,
            renewedReviewBoundDigest: item.sha256,
          }
          : {}),
      },
      ...(input.verifyRenewedReviewApproval !== undefined
        ? { verifyRenewedReviewApproval: input.verifyRenewedReviewApproval }
        : {}),
      ...(input.verifyExplicitReleaseApproval !== undefined
        ? { verifyExplicitReleaseApproval: input.verifyExplicitReleaseApproval }
        : {}),
    })
    if (!check.allowed) {
      return { ok: false, code: check.code, reason: check.reason }
    }
  }

  const summaryRedaction = redactHandoffText(input.rawSummary)
  let strippedCredentialMatches = summaryRedaction.strippedCredentialMatches
  let strippedPrivateLocalPaths = summaryRedaction.strippedPrivateLocalPaths
  const strippedPersonalConnectorItems = 0
  const redactedFieldLabels: string[] = []
  if (
    summaryRedaction.strippedCredentialMatches > 0
    || summaryRedaction.strippedPrivateLocalPaths > 0
  ) {
    redactedFieldLabels.push('approvedSummary')
  }

  const redactedCitations: HandoffCitationItem[] = []
  for (const cit of input.permittedCitations) {
    const citRed = redactHandoffText(cit.excerpt)
    strippedCredentialMatches += citRed.strippedCredentialMatches
    strippedPrivateLocalPaths += citRed.strippedPrivateLocalPaths
    if (
      citRed.strippedCredentialMatches > 0
      || citRed.strippedPrivateLocalPaths > 0
    ) {
      if (!redactedFieldLabels.includes('permittedCitations')) {
        redactedFieldLabels.push('permittedCitations')
      }
    }
    redactedCitations.push({
      sourcePath: cit.sourcePath,
      sourceDigest: cit.sourceDigest,
      excerpt: citRed.redacted,
    })
  }

  const exportDigest = computeHandoffExportDigest({
    tenantId: input.tenantId,
    sourceProjectCode: input.sourceProjectCode,
    destinationProjectCode: input.destinationProjectCode,
    destinationAudienceScope: input.destinationAudienceScope,
    approvedSummary: summaryRedaction.redacted,
    selectedDeliverables: input.selectedDeliverables,
    permittedCitations: redactedCitations,
  })

  // Enforce package-level source audience and origin ceiling across summary + citations + deliverables.
  const packageCheck = evaluateDisclosurePolicy({
    route: 'handoff_export',
    contentDigest: exportDigest,
    destinationProjectCode: input.destinationProjectCode,
    pendingHandoffSourceProjectCode: input.sourceProjectCode,
    destinationAudienceScope: input.destinationAudienceScope,
    metadata: {
      origin: input.selectedDeliverables.length > 0 ? 'derived_mixed' : 'project_vault',
      containsPersonalConnectorOutput: false,
      locallyModifiedContinuation: false,
      ...(input.sourceAudienceScope !== undefined ? { sourceAudienceScope: input.sourceAudienceScope } : {}),
      ...(input.sourceOrigins !== undefined && input.sourceOrigins.length > 0 ? { sourceOrigins: [...input.sourceOrigins] } : {}),
      ...(input.explicitReleaseApprovalId !== undefined ? { explicitReleaseApprovalId: input.explicitReleaseApprovalId } : {}),
      ...(input.explicitReleaseApprovalIds !== undefined && input.explicitReleaseApprovalIds.length > 0
        ? { explicitReleaseApprovalIds: [...input.explicitReleaseApprovalIds] }
        : {}),
      sourceDigests: [
        ...input.selectedDeliverables.map(d => d.sha256),
        ...input.permittedCitations.map(c => c.sourceDigest),
      ],
    },
    ...(input.verifyExplicitReleaseApproval !== undefined
      ? { verifyExplicitReleaseApproval: input.verifyExplicitReleaseApproval }
      : {}),
  })
  if (!packageCheck.allowed) {
    return { ok: false, code: packageCheck.code, reason: packageCheck.reason }
  }

  return {
    ok: true,
    pkg: {
      handoffId: input.handoffId,
      tenantId: input.tenantId,
      sourceProjectCode: input.sourceProjectCode,
      destinationProjectCode: input.destinationProjectCode,
      destinationAudienceScope: input.destinationAudienceScope,
      authorMemberId: input.authorMemberId,
      authorDeviceId: input.authorDeviceId,
      approvedSummary: summaryRedaction.redacted,
      selectedDeliverables: [...input.selectedDeliverables],
      permittedCitations: redactedCitations,
      redactionPreview: {
        strippedCredentialMatches,
        strippedPrivateLocalPaths,
        strippedPersonalConnectorItems,
        redactedFieldLabels,
      },
      exportDigest,
      linkedPublicationId: null,
      status: 'preview',
      createdAt: input.nowIso,
      updatedAt: input.nowIso,
      cancelledAt: null,
      cancelledByMemberId: null,
      deliveredAt: null,
    },
  }
}
