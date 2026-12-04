import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import { z } from 'zod'
import {
  cloudGroupBindingBeginResultSchema,
  cloudGroupBindingConfirmResultSchema,
  cloudGroupChallengeClientSchema,
  cloudInspectResultSchema,
  type CloudGroupBindingBeginInput,
  type CloudGroupBindingConfirmInput,
  type CloudOrgConnectionSummary,
  type ResidentAdminStatus,
} from '../cloud-publish-schema.ts'
import type { AdminBrokerApiResponseClient, NativeAdminBrokerClient, RedactedAdminSessionClient } from './native-broker.ts'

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

/**
 * Use the registered Mac's administrator session for group setup and preserve the local listener interlock.
 * @param broker - Native HTTPS transport with macOS confirmation for commit and release.
 * @param session - Currently authenticated administrator.
 * @param org - Paired organization and pinned server certificate.
 * @param ownership - Companion operations that control the local listener claim.
 * @returns Feishu setup operations for this organization.
 */
export function createNativeFeishuActions(broker: NativeAdminBrokerClient, session: RedactedAdminSessionClient,
  org: CloudOrgConnectionSummary, ownership: FeishuOwnershipActions) {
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
  return {
    inspect,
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
