import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import { z } from 'zod'
import {
  cloudGroupBindingBeginResultSchema,
  cloudGroupBindingConfirmResultSchema,
  cloudGroupChallengeClientSchema,
  cloudInspectResultSchema,
  cloudParticipantChallengeClientSchema,
  cloudParticipantGrantConfirmResultSchema,
  cloudParticipantGrantRevokeResultSchema,
  cloudParticipantVerificationBeginResultSchema,
  type CloudFeishuParticipantClient,
  type CloudGroupBindingBeginInput,
  type CloudGroupBindingBeginResult,
  type CloudGroupBindingConfirmInput,
  type CloudGroupBindingConfirmResult,
  type CloudGroupChallengeClient,
  type CloudInspectResult,
  type CloudOrgConnectionSummary,
  type CloudParticipantChallengeClient,
  type ResidentAdminStatus,
} from '../cloud-publish-schema.ts'
import type {
  AdminBrokerApiResponseClient,
  CloudFeishuStatusClient,
  NativeAdminBrokerClient,
  RedactedAdminSessionClient,
} from './native-broker.ts'

/** Local listener interlocks used before a cloud claim and after a confirmed release. */
export interface FeishuOwnershipActions {
  claim(this: void, appId: string): Promise<ResidentAdminStatus>
  recordRelease(this: void, appId: string, releaseProof: {
    readonly released: true
    readonly listenerStopped: true
    readonly releasedAt: string
  }): Promise<ResidentAdminStatus>
}

function readResponse(response: AdminBrokerApiResponseClient): unknown {
  if (response.statusCode === 200) return response.body
  const diagnostic = z.object({ message: z.string() }).safeParse(response.body)
  throw new Error(diagnostic.success ? diagnostic.data.message : `HTTP ${response.statusCode}`)
}

/** Native administrator Feishu ingress, pilot participant, and group binding operations. */
export interface NativeFeishuActions {
  inspect(): Promise<CloudInspectResult>
  manageCloudFeishu(input: {
    readonly action: 'test' | 'configure' | 'rotate'
    readonly appId?: string | undefined
    readonly domain?: 'https://open.feishu.cn' | 'https://open.larksuite.com' | undefined
  }): Promise<CloudFeishuStatusClient>
  beginParticipantVerification(input: {
    readonly appId: string
    readonly projectCode: string
    readonly label: string
    readonly memberId?: string | undefined
  }): Promise<{ readonly challenge: CloudParticipantChallengeClient; readonly code: string }>
  getParticipantVerificationStatus(challengeId: string): Promise<CloudParticipantChallengeClient>
  cancelParticipantVerification(challengeId: string): Promise<CloudParticipantChallengeClient>
  confirmParticipantGrant(input: {
    readonly challengeId: string
  }): Promise<{ readonly participant: CloudFeishuParticipantClient; readonly challenge: CloudParticipantChallengeClient }>
  revokeParticipantGrant(input: {
    readonly grantId: string
    readonly label: string
    readonly reason?: string | undefined
  }): Promise<{ readonly participant: CloudFeishuParticipantClient }>
  beginGroupBinding(input: CloudGroupBindingBeginInput): Promise<CloudGroupBindingBeginResult>
  getGroupBindingStatus(id: string): Promise<CloudGroupChallengeClient>
  cancelGroupBinding(id: string): Promise<CloudGroupChallengeClient>
  confirmGroupBinding(input: CloudGroupBindingConfirmInput): Promise<CloudGroupBindingConfirmResult>
  releaseCloudOwnership(appId: string): Promise<{ readonly status: ResidentAdminStatus }>
}

/**
 * Use the registered Mac's administrator session for group setup and preserve the local listener interlock.
 * @param broker - Native HTTPS transport with macOS confirmation for commit and release.
 * @param session - Currently authenticated administrator.
 * @param org - Paired organization and pinned server certificate.
 * @param ownership - Companion operations that control the local listener claim.
 * @returns Feishu setup operations for this organization.
 */
export function createNativeFeishuActions(broker: NativeAdminBrokerClient, session: RedactedAdminSessionClient,
  org: CloudOrgConnectionSummary, ownership: FeishuOwnershipActions): NativeFeishuActions {
  const connection = {
    tenantId: session.tenantId, endpointUrl: session.endpointUrl,
    caCertPem: org.caCertPem ?? undefined, serverCertSha256: org.serverCertSha256 ?? undefined,
  }
  const organizationName = org.organizationName ?? session.tenantId
  const request = async (path: string, body: Record<string, unknown>) =>
    readResponse(await broker.adminApiRequest({ ...connection, path, body }))
  const inspect = async () => cloudInspectResultSchema.parse(await request('/v1/admin/deployments/inspect', {}))
  const challengeRequest = async (operation: 'status' | 'cancel', challengeId: string) =>
    z.object({ challenge: cloudGroupChallengeClientSchema }).parse(
      await request(`/v1/admin/feishu/group-binding/${operation}`, { challengeId }),
    ).challenge
  const participantChallengeRequest = async (operation: 'status' | 'cancel', challengeId: string) =>
    z.object({ challenge: cloudParticipantChallengeClientSchema }).parse(
      await request(`/v1/admin/feishu/participants/${operation}`, { challengeId }),
    ).challenge
  return {
    inspect,
    async manageCloudFeishu(input: {
      readonly action: 'test' | 'configure' | 'rotate'
      readonly appId?: string | undefined
      readonly domain?: 'https://open.feishu.cn' | 'https://open.larksuite.com' | undefined
    }): Promise<CloudFeishuStatusClient> {
      if (!org.serverCertSha256) throw new Error('SAVED_ADMIN_DEVICE_NOT_FOUND')
      if ((input.action === 'configure' || input.action === 'rotate') && input.appId?.trim()) {
        await ownership.claim(input.appId.trim())
      }
      return broker.cloudFeishu({
        connection: {
          tenantId: session.tenantId,
          endpointUrl: session.endpointUrl,
          serverCertSha256: org.serverCertSha256,
        },
        action: input.action,
        ...(input.appId?.trim() ? { appId: input.appId.trim() } : {}),
        ...(input.domain ? { domain: input.domain } : {}),
      })
    },
    async beginParticipantVerification(input: {
      readonly appId: string
      readonly projectCode: string
      readonly label: string
      readonly memberId?: string | undefined
    }) {
      return cloudParticipantVerificationBeginResultSchema.parse(
        await request('/v1/admin/feishu/participants/begin', {
          appId: input.appId,
          projectCode: input.projectCode,
          label: input.label.trim(),
          ...(input.memberId?.trim() ? { memberId: input.memberId.trim() } : {}),
        }),
      )
    },
    getParticipantVerificationStatus: (challengeId: string) => participantChallengeRequest('status', challengeId),
    cancelParticipantVerification: (challengeId: string) => participantChallengeRequest('cancel', challengeId),
    async confirmParticipantGrant(input: { readonly challengeId: string }) {
      const challenge = await participantChallengeRequest('status', input.challengeId)
      if (challenge.status !== 'captured' || !challenge.capturedPerson || !challenge.capturedChatId) {
        throw new Error('PARTICIPANT_CHALLENGE_MISMATCH')
      }
      return cloudParticipantGrantConfirmResultSchema.parse(readResponse(await broker.privilegedRequest({
        ...connection,
        path: '/v1/admin/feishu/participants/confirm',
        body: { challengeId: input.challengeId },
        confirmation: {
          action: 'grant_feishu_participant',
          organizationName,
          requestId: challenge.challengeId,
          audienceSummary: `${challenge.label} · ${challenge.capturedPerson.value} · ${challenge.capturedChatId}`,
        },
      })))
    },
    async revokeParticipantGrant(input: { readonly grantId: string; readonly label: string; readonly reason?: string | undefined }) {
      return cloudParticipantGrantRevokeResultSchema.parse(readResponse(await broker.privilegedRequest({
        ...connection,
        path: '/v1/admin/feishu/participants/revoke',
        body: {
          grantId: input.grantId,
          ...(input.reason?.trim() ? { reason: input.reason.trim() } : {}),
        },
        confirmation: {
          action: 'revoke_feishu_participant',
          organizationName,
          requestId: input.grantId,
          audienceSummary: input.label,
        },
      })))
    },
    async beginGroupBinding(input: CloudGroupBindingBeginInput) {
      await ownership.claim(input.appId)
      return cloudGroupBindingBeginResultSchema.parse(await request('/v1/admin/feishu/group-binding/begin', input))
    },
    getGroupBindingStatus: (id: string) => challengeRequest('status', id),
    cancelGroupBinding: (id: string) => challengeRequest('cancel', id),
    async confirmGroupBinding({ appId, ...body }: CloudGroupBindingConfirmInput) {
      const challenge = await challengeRequest('status', body.challengeId)
      if (challenge.appId !== appId || challenge.status !== 'captured' || !challenge.capturedChatId) {
        throw new Error('GROUP_BINDING_CHALLENGE_MISMATCH')
      }
      await ownership.claim(appId)
      return cloudGroupBindingConfirmResultSchema.parse(readResponse(await broker.privilegedRequest({
        ...connection, path: '/v1/admin/feishu/group-binding/confirm', body,
        confirmation: { action: 'confirm_group_binding', organizationName, requestId: challenge.challengeId,
          candidateRevisionId: challenge.targetRevisionId,
          audienceSummary: `${appId} · ${challenge.capturedChatId} · ${body.recipientPolicy}` },
      })))
    },
    async releaseCloudOwnership(appId: string) {
      const { active } = await inspect()
      const released = z.object({
        released: z.literal(true), appId: z.literal(appId), releasedAt: z.string().min(1),
        listenerStopped: z.literal(true),
      }).parse(readResponse(await broker.privilegedRequest({
        ...connection, path: '/v1/admin/feishu/release',
        body: { releaseRequestId: randomUUID(), appId, expectedActiveRevisionId: active.activeRevisionId,
          expectedGeneration: active.generation },
        confirmation: { action: 'release_feishu_app', organizationName, requestId: appId,
          candidateRevisionId: active.activeRevisionId, audienceSummary: appId },
      })))
      const { releasedAt, listenerStopped } = released
      return { status: await ownership.recordRelease(appId, { released: true, releasedAt, listenerStopped }) }
    },
  }
}
