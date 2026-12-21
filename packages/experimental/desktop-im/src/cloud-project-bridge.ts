/**
 * Enrolled-device HTTPS Cloud Project Hub bridge connecting `ctx.projectWorkspaces`
 * to the organization's pinned TLS 1.3 Linux Project Hub without exposing SSH
 * or host administrator controls to ordinary members.
 * @module @deepseek-ai/dsh-experimental-desktop-im
 */

import { createHash } from 'node:crypto'
import { mkdir, realpath, stat } from 'node:fs/promises'
import { basename, isAbsolute, join, resolve } from 'node:path'
import type {
  CloudJoinedProjectsResult,
  CloudProjectAssetDownloadInput,
  CloudProjectAssetDownloadResult,
  CloudProjectAssetItemView,
  CloudProjectAssetRemoveInput,
  CloudProjectAssetUploadInput,
  CloudProjectAssetUploadResult,
  CloudProjectAssignmentCancelInput,
  CloudProjectAssignmentSubmitInput,
  CloudProjectAssignmentSubmitResult,
  CloudProjectAssignmentView,
  CloudProjectDisclosureApprovalView,
  CloudProjectDisclosureCancelInput,
  CloudProjectDisclosureReviewRequestInput,
  CloudProjectDisclosureReviewRequestResult,
  CloudProjectHandoffCancelInput,
  CloudProjectHandoffInput,
  CloudProjectHandoffPackageView,
  CloudProjectHandoffPreviewView,
  CloudProjectHandoffSubmitInput,
  CloudProjectHubBridge,
  CloudProjectKbReadInput,
  CloudProjectKbReadView,
  CloudProjectKbRetrieveInput,
  CloudProjectKbRetrieveView,
  CloudProjectOverview,
  CloudProjectPlanBoardView,
  CloudProjectPlanMutateInput,
  CloudProjectPlanMutateResult,
  CloudProjectScheduleActionKind,
  CloudProjectScheduleBrokerPrepared,
  CloudProjectScheduleOccurrenceView,
  CloudProjectSchedulesOverview,
  CloudProjectScheduleView,
} from '@deepseek-ai/dsh-experimental-project-workspace'
import {
  disclosureMetadataSchema,
  evaluateDisclosurePolicy,
  type CloudProjectAssetRecord,
  type CloudProjectRenewedApprovalRecord,
  type CloudScheduleOccurrenceRecord,
  type CloudScheduleRecord,
  type HandoffExportPackage,
  type PlanMutationOp,
  type RemoteResidentAdminClient,
} from '@deepseek-ai/dsh-experimental-im-feishu/desktop'

/** Enrolled-device connection handle supplied by {@link CloudPublishStore}. */
export interface EnrolledProjectClientHandle {
  readonly client: RemoteResidentAdminClient
  readonly deviceToken: string
  readonly memberId: string
  readonly organizationName: string
  readonly prepareProjectScheduleBroker?: (input: {
    readonly projectCode: string
    readonly action: CloudProjectScheduleActionKind
    readonly payload: Readonly<Record<string, unknown>>
  }) => Promise<CloudProjectScheduleBrokerPrepared>
}

/** Provider callback returning the enrolled member's pinned HTTPS client or null when offline/un-enrolled. */
export type EnrolledProjectClientResolver = () => Promise<EnrolledProjectClientHandle | null>

function createCodedBridgeError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code })
}

function toBridgeError(error: unknown, fallback: string): Error {
  if (error instanceof Error) return error
  return createCodedBridgeError('CLOUD_PROJECT_ERROR', fallback)
}

function mapAssetRecord(asset: CloudProjectAssetRecord): CloudProjectAssetItemView {
  return {
    projectCode: asset.projectCode,
    relativePath: asset.relativePath,
    currentDigest: asset.currentDigest,
    currentVersion: asset.versions.length,
    byteLength: asset.currentByteLength,
    contentType: asset.mediaType,
    status: asset.status === 'active' ? 'active' : 'removed',
    sourceAudienceScope: asset.sourceAudienceScope,
    versions: asset.versions.map(v => ({
      versionNumber: v.versionNumber,
      digest: v.sha256,
      byteLength: v.byteLength,
      contentType: v.mediaType,
      committedByMemberId: v.uploadedByMemberId,
      committedAt: v.uploadedAt,
      kbIndexed: asset.kbRawRelPath !== null,
    })),
    kbRawRelPath: asset.kbRawRelPath,
    updatedAt: asset.updatedAt,
  }
}

function mapHandoffPackage(pkg: HandoffExportPackage): CloudProjectHandoffPackageView {
  const redactionCount = pkg.redactionPreview.strippedCredentialMatches
    + pkg.redactionPreview.strippedPrivateLocalPaths
    + pkg.redactionPreview.strippedPersonalConnectorItems
  return {
    handoffId: pkg.handoffId,
    tenantId: pkg.tenantId,
    sourceProjectCode: pkg.sourceProjectCode,
    destinationProjectCode: pkg.destinationProjectCode,
    destinationAudienceScope: pkg.destinationAudienceScope,
    submittedByMemberId: pkg.authorMemberId,
    summary: pkg.approvedSummary,
    deliverables: pkg.selectedDeliverables.map(item => ({
      relativePath: item.relativePath,
      sha256: item.sha256,
      byteLength: item.byteLength,
      mediaType: item.mediaType,
      origin: item.origin,
      containsPersonalConnectorOutput: item.containsPersonalConnectorOutput,
      locallyModifiedContinuation: item.locallyModifiedContinuation,
    })),
    citations: pkg.permittedCitations.map(c => ({
      sourcePath: c.sourcePath,
      sourceDigest: c.sourceDigest,
      excerpt: c.excerpt,
    })),
    handoffDigest: pkg.exportDigest,
    redactionCount,
    status: pkg.status,
    createdAt: pkg.createdAt,
    updatedAt: pkg.updatedAt,
  }
}

function mapDisclosureApproval(rec: CloudProjectRenewedApprovalRecord): CloudProjectDisclosureApprovalView {
  return {
    approvalId: rec.approvalId,
    projectCode: rec.projectCode,
    destinationProjectCode: rec.destinationProjectCode ?? null,
    boundDigest: rec.boundDigest,
    destinationAudienceScope: rec.destinationAudienceScope,
    requestedByMemberId: rec.requestedByMemberId ?? null,
    requestedAt: rec.requestedAt ?? null,
    sourcePath: rec.sourcePath ?? null,
    reason: rec.reason ?? null,
    linkedPublicationId: rec.linkedPublicationId ?? null,
    approvedByMemberId: rec.approvedByMemberId,
    approvedAt: rec.approvedAt,
    status: rec.status,
  }
}

function mapScheduleRecord(rec: CloudScheduleRecord): CloudProjectScheduleView {
  return {
    scheduleRuleId: rec.scheduleRuleId,
    tenantId: rec.tenantId,
    projectCode: rec.projectCode,
    dispatchId: rec.dispatchId ?? null,
    targetId: rec.targetId ?? null,
    employeeId: rec.employeeId,
    title: rec.title,
    prompt: rec.prompt,
    timing: rec.timing,
    clientTimeZone: rec.clientTimeZone,
    recipient: rec.recipient,
    stopCondition: rec.stopCondition,
    ...(rec.budget !== undefined ? { budget: rec.budget } : {}),
    state: rec.state,
    ...(rec.circuitBreakerState !== undefined ? { circuitBreakerState: rec.circuitBreakerState } : {}),
    ...(rec.executionIdentityId !== undefined ? { executionIdentityId: rec.executionIdentityId } : {}),
    runCount: rec.runCount,
    consecutiveFailures: rec.consecutiveFailures,
    ...(rec.totalTokensUsed !== undefined ? { totalTokensUsed: rec.totalTokensUsed } : {}),
    stopReason: rec.stopReason,
    lastOccurrenceAt: rec.lastOccurrenceAt,
    createdByMemberId: rec.createdByMemberId,
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
  }
}

function mapOccurrenceRecord(rec: CloudScheduleOccurrenceRecord): CloudProjectScheduleOccurrenceView {
  return {
    occurrenceKey: rec.occurrenceKey,
    scheduleRuleId: rec.scheduleRuleId,
    projectCode: rec.projectCode,
    ...(rec.dispatchId !== undefined ? { dispatchId: rec.dispatchId } : {}),
    occurrenceAt: rec.occurrenceAt,
    executionStatus: rec.executionStatus,
    deliveryStatus: rec.deliveryStatus,
    deliveryChannel: rec.deliveryChannel,
    deliveryReceiptKind: rec.deliveryReceiptKind,
    ...(rec.executionIdentityId !== undefined ? { executionIdentityId: rec.executionIdentityId } : {}),
    sentMessageId: rec.sentMessageId,
    recipientConfirmedAt: rec.recipientConfirmedAt,
    resultText: rec.resultText,
    reason: rec.reason,
    ...(rec.attemptCount !== undefined ? { attemptCount: rec.attemptCount } : {}),
    ...(rec.retryCount !== undefined ? { retryCount: rec.retryCount } : {}),
    ...(rec.stepsUsed !== undefined ? { stepsUsed: rec.stepsUsed } : {}),
    ...(rec.tokensUsed !== undefined ? { tokensUsed: rec.tokensUsed } : {}),
    reconciliationAction: rec.reconciliationAction,
    reconciliationNote: rec.reconciliationNote,
    reconciledByMemberId: rec.reconciledByMemberId,
    reconciledAt: rec.reconciledAt,
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
  }
}

function mapPlanOps(ops: CloudProjectPlanMutateInput['operations']): PlanMutationOp[] {
  return ops.map((op): PlanMutationOp => {
    if (op.kind === 'remove_item') {
      return { kind: 'remove_item', itemId: op.itemId }
    }
    if (op.kind === 'update_item') {
      return {
        kind: 'update_item',
        itemId: op.itemId,
        ...(op.title !== undefined ? { title: op.title } : {}),
        ...(op.description !== undefined ? { description: op.description } : {}),
        ...(op.status !== undefined ? { status: op.status } : {}),
        ...(op.assigneeKind !== undefined ? { assigneeKind: op.assigneeKind } : {}),
        ...(op.assigneeId !== undefined ? { assigneeId: op.assigneeId } : {}),
        ...(op.assigneeLabel !== undefined ? { assigneeLabel: op.assigneeLabel } : {}),
        ...(op.linkedAssetPaths !== undefined ? { linkedAssetPaths: [...op.linkedAssetPaths] } : {}),
      }
    }
    return {
      kind: 'add_item',
      title: op.title,
      ...(op.itemId !== undefined ? { itemId: op.itemId } : {}),
      ...(op.description !== undefined ? { description: op.description } : {}),
      ...(op.status !== undefined ? { status: op.status } : {}),
      ...(op.assigneeKind !== undefined ? { assigneeKind: op.assigneeKind } : {}),
      ...(op.assigneeId !== undefined ? { assigneeId: op.assigneeId } : {}),
      ...(op.assigneeLabel !== undefined ? { assigneeLabel: op.assigneeLabel } : {}),
      ...(op.linkedAssetPaths !== undefined ? { linkedAssetPaths: [...op.linkedAssetPaths] } : {}),
      ...(op.privateTaskId !== undefined ? { privateTaskId: op.privateTaskId } : {}),
      ...(op.privateTaskTitle !== undefined ? { privateTaskTitle: op.privateTaskTitle } : {}),
    }
  })
}

const DEFAULT_UPLOAD_CHUNK_BYTES = 128 * 1024

/**
 * Create a {@link CloudProjectHubBridge} backed by the enrolled desktop member's pinned
 * HTTPS `RemoteResidentAdminClient`. Returns `{ enrolled: false, projects: [] }` offline
 * when the desktop has not joined an organization.
 *
 * @param resolveClient - Callback returning the enrolled member device handle or null.
 * @returns Live enrolled-device Cloud Project Hub bridge.
 */
export function createCloudProjectHubBridge(
  resolveClient: EnrolledProjectClientResolver,
): CloudProjectHubBridge {
  const requireEnrolled = async (): Promise<EnrolledProjectClientHandle> => {
    const handle = await resolveClient()
    if (handle === null) {
      throw createCodedBridgeError(
        'CLOUD_NOT_ENROLLED',
        'Connect this desktop to an organization before accessing cloud projects',
      )
    }
    return handle
  }

  return {
    async listJoinedProjects(): Promise<CloudJoinedProjectsResult> {
      const handle = await resolveClient()
      if (handle === null) {
        return { enrolled: false, organizationName: null, memberId: null, projects: [] }
      }
      try {
        const projects = await handle.client.listJoinedCloudProjects(handle.deviceToken)
        return {
          enrolled: true,
          organizationName: handle.organizationName,
          memberId: handle.memberId,
          projects,
        }
      } catch (error) {
        throw toBridgeError(error, 'Failed to discover joined cloud projects')
      }
    },

    async getProjectOverview(projectCode: string): Promise<CloudProjectOverview> {
      const { client, deviceToken } = await requireEnrolled()
      try {
        const [projects, plan, activity, assets, assignments, handoffs, disclosureApprovals, schedulesOverview] = await Promise.all([
          client.listJoinedCloudProjects(deviceToken),
          client.queryProjectPlan(deviceToken, { projectCode }),
          client.listProjectActivity(deviceToken, { projectCode, limit: 100 }),
          client.listProjectAssets(deviceToken, { projectCode }),
          client.listProjectAssignments(deviceToken, projectCode),
          client.listProjectHandoffs(deviceToken, projectCode),
          client.listRenewedDisclosureApprovals(deviceToken, projectCode),
          Promise.all([
            client.listProjectSchedules(deviceToken, { projectCode }),
            client.listProjectScheduleOccurrences(deviceToken, { projectCode }),
          ]).then(([listed, occs]): CloudProjectSchedulesOverview => ({
            schedules: listed.schedules.map(mapScheduleRecord),
            occurrences: occs.occurrences.map(mapOccurrenceRecord),
            identity: listed.identity,
            ceilings: listed.ceilings,
            dispatcherEnabled: listed.dispatcherEnabled,
          })).catch((err: unknown) => {
            // Pre-P2 servers without `/v1/org/projects/schedules/*` stay readable without failing P1 overview.
            void err
            return undefined
          }),
        ])
        const summary = projects.find(p => p.projectCode === projectCode)
        if (!summary) {
          throw createCodedBridgeError(
            'PROJECT_NOT_AUTHORIZED',
            `Cloud project '${projectCode}' is not authorized for this member`,
          )
        }
        return {
          summary,
          plan: plan as CloudProjectPlanBoardView,
          activity,
          assets: assets.map(mapAssetRecord),
          assignments,
          handoffs: handoffs.map(mapHandoffPackage),
          disclosureApprovals: disclosureApprovals.map(mapDisclosureApproval),
          ...(schedulesOverview !== undefined ? { schedules: schedulesOverview } : {}),
        }
      } catch (error) {
        throw toBridgeError(error, `Failed to load cloud project '${projectCode}'`)
      }
    },

    async mutatePlan(input: CloudProjectPlanMutateInput): Promise<CloudProjectPlanMutateResult> {
      const { client, deviceToken } = await requireEnrolled()
      try {
        const res = await client.mutateProjectPlan(deviceToken, {
          projectCode: input.projectCode,
          expectedRevision: input.expectedRevision,
          operationId: input.operationId,
          operations: mapPlanOps(input.operations),
        })
        return {
          plan: {
            projectCode: res.projectCode,
            revision: res.revision,
            items: res.items,
            updatedAt: res.updatedAt,
          },
          idempotentReplay: res.idempotentReplay,
        }
      } catch (error) {
        throw toBridgeError(error, 'Failed to update cloud project plan')
      }
    },

    async uploadAsset(input: CloudProjectAssetUploadInput): Promise<CloudProjectAssetUploadResult> {
      const { client, deviceToken } = await requireEnrolled()
      try {
        const bytes = Buffer.from(input.contentBase64, 'base64')
        const expectedSha256 = createHash('sha256').update(bytes).digest('hex')
        const destinationAudienceScope = input.destinationAudienceScope ?? 'project_members'
        const disclosureMeta = disclosureMetadataSchema.parse({
          origin: input.disclosure?.origin ?? 'local_authored',
          containsPersonalConnectorOutput: input.disclosure?.containsPersonalConnectorOutput ?? false,
          locallyModifiedContinuation: input.disclosure?.locallyModifiedContinuation ?? false,
          ...(input.disclosure?.sourceAudienceScope !== undefined
            ? { sourceAudienceScope: input.disclosure.sourceAudienceScope }
            : {}),
          ...(input.disclosure?.sourceOrigins !== undefined && input.disclosure.sourceOrigins.length > 0
            ? { sourceOrigins: input.disclosure.sourceOrigins.map(o => ({ projectCode: o.projectCode, audienceScope: o.audienceScope })) }
            : {}),
          ...(input.disclosure?.sourceDigests !== undefined ? { sourceDigests: [...input.disclosure.sourceDigests] } : {}),
          ...(input.disclosure?.renewedReviewApprovalId !== undefined
            ? {
              renewedReviewApprovalId: input.disclosure.renewedReviewApprovalId,
              renewedReviewBoundDigest: input.disclosure.renewedReviewBoundDigest ?? expectedSha256,
            }
            : {}),
          ...(input.disclosure?.explicitReleaseApprovalId !== undefined
            ? { explicitReleaseApprovalId: input.disclosure.explicitReleaseApprovalId }
            : {}),
          ...(input.disclosure?.explicitReleaseApprovalIds !== undefined && input.disclosure.explicitReleaseApprovalIds.length > 0
            ? { explicitReleaseApprovalIds: [...input.disclosure.explicitReleaseApprovalIds] }
            : {}),
        })
        // Local Desktop pre-transfer disclosure gate (fails closed BEFORE sending any bytes to Linux!).
        // Server still verifies approval IDs live; locally we block unconditional denials (personal connector,
        // modified continuation missing an approval ID, cross-project restricted transfer or audience widening
        // missing an explicit release ID).
        const preflight = evaluateDisclosurePolicy({
          route: 'project_asset_push',
          contentDigest: expectedSha256,
          destinationProjectCode: input.projectCode,
          destinationAudienceScope,
          metadata: disclosureMeta,
          verifyRenewedReviewApproval: id => id.trim().length > 0,
          verifyExplicitReleaseApproval: id => id.trim().length > 0,
        })
        if (!preflight.allowed) {
          throw createCodedBridgeError(preflight.code, preflight.reason)
        }
        const begun = await client.beginProjectAssetUpload(deviceToken, {
          projectCode: input.projectCode,
          relativePath: input.relativePath,
          mediaType: input.contentType,
          expectedByteLength: bytes.byteLength,
          expectedSha256,
          expectedBaseDigest: input.expectedBaseDigest,
          destinationAudienceScope,
          ...(input.disclosure !== undefined ? { disclosure: disclosureMeta } : {}),
        })
        for (let offset = 0; offset < bytes.byteLength; offset += DEFAULT_UPLOAD_CHUNK_BYTES) {
          const slice = bytes.subarray(offset, Math.min(bytes.byteLength, offset + DEFAULT_UPLOAD_CHUNK_BYTES))
          await client.uploadProjectAssetChunk(deviceToken, {
            projectCode: input.projectCode,
            uploadId: begun.uploadId,
            offset,
            dataBase64: slice.toString('base64'),
          })
        }
        const committed = await client.commitProjectAssetUpload(deviceToken, {
          projectCode: input.projectCode,
          uploadId: begun.uploadId,
          expectedBaseDigest: input.expectedBaseDigest,
          operationId: input.operationId,
        })
        return { asset: mapAssetRecord(committed.asset), idempotentReplay: committed.idempotentReplay }
      } catch (error) {
        throw toBridgeError(error, 'Failed to upload cloud project asset')
      }
    },

    async downloadAssetToLocal(input: CloudProjectAssetDownloadInput): Promise<CloudProjectAssetDownloadResult> {
      const { client, deviceToken } = await requireEnrolled()
      if (!isAbsolute(input.destinationDir)) {
        throw createCodedBridgeError('INVALID_DESTINATION_DIR', 'Destination directory must be an absolute path')
      }
      try {
        await mkdir(input.destinationDir, { recursive: true })
        const canonicalDest = await realpath(input.destinationDir)
        const info = await stat(canonicalDest)
        if (!info.isDirectory()) {
          throw createCodedBridgeError('INVALID_DESTINATION_DIR', 'Destination must be a directory')
        }
        const safeName = basename(input.relativePath)
        const targetPath = resolve(canonicalDest, safeName)
        if (!targetPath.startsWith(join(canonicalDest, '')) && targetPath !== canonicalDest) {
          throw createCodedBridgeError('INVALID_ASSET_PATH', 'Unsafe local download path')
        }
        const downloaded = await client.downloadProjectAssetToLocal(deviceToken, {
          projectCode: input.projectCode,
          relativePath: input.relativePath,
          destPath: targetPath,
          ...(input.expectedDigest !== undefined ? { versionDigest: input.expectedDigest } : {}),
        })
        return {
          localPath: downloaded.destPath,
          digest: downloaded.sha256,
          byteLength: downloaded.byteLength,
          sourceAudienceScope: downloaded.sourceAudienceScope,
        }
      } catch (error) {
        throw toBridgeError(error, 'Failed to download cloud project asset')
      }
    },

    async removeAsset(input: CloudProjectAssetRemoveInput): Promise<CloudProjectAssetItemView> {
      const { client, deviceToken } = await requireEnrolled()
      try {
        const res = await client.removeProjectAsset(deviceToken, input)
        return mapAssetRecord(res)
      } catch (error) {
        throw toBridgeError(error, 'Failed to remove cloud project asset')
      }
    },

    async retrieveKb(input: CloudProjectKbRetrieveInput): Promise<CloudProjectKbRetrieveView> {
      const { client, deviceToken } = await requireEnrolled()
      try {
        const res = await client.retrieveProjectKb(deviceToken, input)
        return res as CloudProjectKbRetrieveView
      } catch (error) {
        throw toBridgeError(error, 'Failed to search cloud project knowledge base')
      }
    },

    async readKb(input: CloudProjectKbReadInput): Promise<CloudProjectKbReadView> {
      const { client, deviceToken } = await requireEnrolled()
      try {
        const res = await client.readProjectKb(deviceToken, input)
        return res
      } catch (error) {
        throw toBridgeError(error, 'Failed to read cloud project knowledge source')
      }
    },

    async submitAssignment(input: CloudProjectAssignmentSubmitInput): Promise<CloudProjectAssignmentSubmitResult> {
      const { client, deviceToken } = await requireEnrolled()
      try {
        const res = await client.submitProjectAssignment(deviceToken, input)
        return {
          assignment: res.assignment,
          idempotentReplay: res.idempotentReplay,
        }
      } catch (error) {
        throw toBridgeError(error, 'Failed to submit cloud project assignment')
      }
    },

    async cancelAssignment(input: CloudProjectAssignmentCancelInput): Promise<CloudProjectAssignmentView> {
      const { client, deviceToken } = await requireEnrolled()
      try {
        const res = await client.cancelProjectAssignment(deviceToken, input)
        return res
      } catch (error) {
        throw toBridgeError(error, 'Failed to cancel cloud project assignment')
      }
    },

    async previewHandoff(input: CloudProjectHandoffInput): Promise<CloudProjectHandoffPreviewView> {
      const { client, deviceToken } = await requireEnrolled()
      try {
        // NEVER transmit private personal-connector snippets or personal-connector deliverables to Linux!
        if ((input.rawPersonalConnectorSnippets ?? []).some(s => s.trim().length > 0)) {
          throw createCodedBridgeError(
            'PERSONAL_CONNECTOR_OUTPUT_BLOCKED',
            'Personal-connector raw snippets cannot leave the local device or enter handoff exports',
          )
        }
        for (const item of input.deliverables) {
          const check = evaluateDisclosurePolicy({
            route: 'handoff_export',
            contentDigest: item.sha256,
            destinationProjectCode: input.destinationProjectCode,
            pendingHandoffSourceProjectCode: input.sourceProjectCode,
            destinationAudienceScope: input.destinationAudienceScope,
            metadata: disclosureMetadataSchema.parse({
              origin: item.origin,
              containsPersonalConnectorOutput: item.containsPersonalConnectorOutput ?? false,
              locallyModifiedContinuation: item.locallyModifiedContinuation ?? false,
              sourceDigests: [item.sha256],
              ...(input.renewedReviewApprovalId !== undefined
                ? {
                  renewedReviewApprovalId: input.renewedReviewApprovalId,
                  renewedReviewBoundDigest: item.sha256,
                }
                : {}),
              ...(input.explicitReleaseApprovalId !== undefined
                ? { explicitReleaseApprovalId: input.explicitReleaseApprovalId }
                : {}),
              ...(input.explicitReleaseApprovalIds !== undefined && input.explicitReleaseApprovalIds.length > 0
                ? { explicitReleaseApprovalIds: [...input.explicitReleaseApprovalIds] }
                : {}),
            }),
            verifyRenewedReviewApproval: id => id.trim().length > 0,
            verifyExplicitReleaseApproval: id => id.trim().length > 0,
          })
          if (!check.allowed) {
            throw createCodedBridgeError(check.code, check.reason)
          }
        }
        const pkg = await client.previewProjectHandoff(deviceToken, {
          sourceProjectCode: input.sourceProjectCode,
          destinationProjectCode: input.destinationProjectCode,
          destinationAudienceScope: input.destinationAudienceScope,
          rawSummary: input.summary,
          selectedDeliverables: input.deliverables.map(item => ({
            relativePath: item.relativePath,
            sha256: item.sha256,
            byteLength: item.byteLength,
            mediaType: item.mediaType,
            origin: item.origin,
            containsPersonalConnectorOutput: item.containsPersonalConnectorOutput ?? false,
            locallyModifiedContinuation: item.locallyModifiedContinuation ?? false,
          })),
          permittedCitations: input.citations.map(c => ({
            sourcePath: c.sourcePath,
            sourceDigest: c.sourceDigest,
            excerpt: c.excerpt,
          })),
          ...(input.renewedReviewApprovalId !== undefined ? { renewedReviewApprovalId: input.renewedReviewApprovalId } : {}),
          ...(input.explicitReleaseApprovalId !== undefined ? { explicitReleaseApprovalId: input.explicitReleaseApprovalId } : {}),
          ...(input.explicitReleaseApprovalIds !== undefined && input.explicitReleaseApprovalIds.length > 0
            ? { explicitReleaseApprovalIds: [...input.explicitReleaseApprovalIds] }
            : {}),
        })
        const mapped = mapHandoffPackage(pkg)
        return {
          handoffId: mapped.handoffId,
          redactedSummary: mapped.summary,
          redactionCount: mapped.redactionCount,
          handoffDigest: mapped.handoffDigest,
        }
      } catch (error) {
        throw toBridgeError(error, 'Failed to preview redacted handoff export')
      }
    },

    async submitHandoff(input: CloudProjectHandoffSubmitInput): Promise<CloudProjectHandoffPackageView> {
      const { client, deviceToken } = await requireEnrolled()
      try {
        const pkg = await client.submitProjectHandoff(deviceToken, {
          handoffId: input.handoffId,
          expectedExportDigest: input.expectedHandoffDigest,
          expectedDestinationProjectCode: input.expectedDestinationProjectCode,
          expectedDestinationAudienceScope: input.expectedDestinationAudienceScope,
        })
        return mapHandoffPackage(pkg)
      } catch (error) {
        throw toBridgeError(error, 'Failed to submit digest-bound handoff export')
      }
    },

    async cancelHandoff(input: CloudProjectHandoffCancelInput): Promise<CloudProjectHandoffPackageView> {
      const { client, deviceToken } = await requireEnrolled()
      try {
        const pkg = await client.cancelProjectHandoff(deviceToken, input)
        return mapHandoffPackage(pkg)
      } catch (error) {
        throw toBridgeError(error, 'Failed to cancel handoff export')
      }
    },

    async readHandoff(handoffId: string): Promise<CloudProjectHandoffPackageView> {
      const { client, deviceToken } = await requireEnrolled()
      try {
        const pkg = await client.readProjectHandoff(deviceToken, handoffId)
        return mapHandoffPackage(pkg)
      } catch (error) {
        throw toBridgeError(error, 'Failed to read approved handoff export')
      }
    },

    async requestDisclosureReview(
      input: CloudProjectDisclosureReviewRequestInput,
    ): Promise<CloudProjectDisclosureReviewRequestResult> {
      const { client, deviceToken } = await requireEnrolled()
      try {
        const res = await client.requestRenewedDisclosureReview(deviceToken, input)
        return {
          approval: mapDisclosureApproval(res.approval),
          publicationId: res.publicationId,
        }
      } catch (error) {
        throw toBridgeError(error, 'Failed to request renewed disclosure review')
      }
    },

    async cancelDisclosureReview(
      input: CloudProjectDisclosureCancelInput,
    ): Promise<CloudProjectDisclosureApprovalView> {
      const { client, deviceToken } = await requireEnrolled()
      try {
        const res = await client.cancelRenewedDisclosureReview(deviceToken, input)
        return mapDisclosureApproval(res)
      } catch (error) {
        throw toBridgeError(error, 'Failed to cancel renewed disclosure review')
      }
    },

    async listDisclosureApprovals(projectCode: string): Promise<readonly CloudProjectDisclosureApprovalView[]> {
      const { client, deviceToken } = await requireEnrolled()
      try {
        const res = await client.listRenewedDisclosureApprovals(deviceToken, projectCode)
        return res.map(mapDisclosureApproval)
      } catch (error) {
        throw toBridgeError(error, 'Failed to list renewed disclosure approvals')
      }
    },

    async listProjectSchedules(projectCode: string): Promise<CloudProjectSchedulesOverview> {
      const { client, deviceToken } = await requireEnrolled()
      try {
        const [listed, occs] = await Promise.all([
          client.listProjectSchedules(deviceToken, { projectCode }),
          client.listProjectScheduleOccurrences(deviceToken, { projectCode }),
        ])
        return {
          schedules: listed.schedules.map(mapScheduleRecord),
          occurrences: occs.occurrences.map(mapOccurrenceRecord),
          identity: listed.identity,
          ceilings: listed.ceilings,
          dispatcherEnabled: listed.dispatcherEnabled,
        }
      } catch (error) {
        throw toBridgeError(error, 'Failed to list cloud project schedules')
      }
    },

    async listProjectScheduleOccurrences(input: {
      readonly projectCode: string
      readonly scheduleRuleId?: string | undefined
    }): Promise<readonly CloudProjectScheduleOccurrenceView[]> {
      const { client, deviceToken } = await requireEnrolled()
      try {
        const res = await client.listProjectScheduleOccurrences(deviceToken, input)
        return res.occurrences.map(mapOccurrenceRecord)
      } catch (error) {
        throw toBridgeError(error, 'Failed to list cloud project schedule occurrences')
      }
    },

    async prepareProjectScheduleBroker(input: {
      readonly projectCode: string
      readonly action: CloudProjectScheduleActionKind
      readonly payload: Readonly<Record<string, unknown>>
    }): Promise<CloudProjectScheduleBrokerPrepared> {
      const handle = await requireEnrolled()
      if (handle.prepareProjectScheduleBroker === undefined) {
        throw createCodedBridgeError(
          'PROJECT_SCHEDULE_BROKER_UNAVAILABLE',
          'Native project schedule confirmation preparation is unavailable on this connection',
        )
      }
      try {
        return await handle.prepareProjectScheduleBroker(input)
      } catch (error) {
        throw toBridgeError(error, 'Failed to prepare native confirmation proof for project schedule')
      }
    },
  }
}
