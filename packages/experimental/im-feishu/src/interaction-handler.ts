/** Compose tenant delivery handling with optional explicit human interaction answerers. */
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ApprovalActionId } from './approval-actions.ts'
import type { TenantApprovalBroker } from './approval-broker.ts'
import type { QuestionActionId, TenantQuestionBroker } from './question-broker.ts'
import type { TenantRuntimeService } from './runtime-service.ts'
import type { TenantRuntimeIpcHandler, SubmitDeliveryRequest, GetDeliveryRequest, CancelDeliveryRequest, GetApprovalContextRequest,
  RouteCommandRequest, RouteCommandResponse, AuthorizeResultRequest, AuthorizeResultResponse,
  SyncGroupAudienceRequest, SyncGroupAudienceResponse,
  SettleResultRequest, SettleResultResponse,
  StageAttachmentChunkRequest, StageAttachmentChunkResponse,
  ProjectPublicationCardDecisionRequest, ProjectPublicationCardDecisionResponse,
  GroupBindingChallengeRequest, GroupBindingChallengeResponse,
  ParticipantVerificationChallengeRequest, ParticipantVerificationChallengeResponse } from './ipc.ts'
import type { ListInteractionsRequest, ListInteractionsResponse, AnswerInteractionRequest, AnswerInteractionResponse } from './interaction-protocol.ts'
import type { PublicationActionRequest, PublicationActionResponse } from './publication-protocol.ts'

/** Optional Phase 3 handler; Phase 2 profiles compose the runtime directly. */
export class TenantInteractionHandler implements TenantRuntimeIpcHandler {
  /**
   * @param runtime - Tenant-owned delivery service.
   * @param approvals - Tenant-owned approval requests.
   * @param questions - Tenant-owned structured questions.
   */
  constructor(private readonly runtime: TenantRuntimeService, private readonly approvals: TenantApprovalBroker,
    private readonly questions: TenantQuestionBroker) {}

  handleSubmitDelivery(request: SubmitDeliveryRequest) { return this.runtime.handleSubmitDelivery(request) }
  handleStageAttachmentChunk(request: StageAttachmentChunkRequest): Promise<StageAttachmentChunkResponse> {
    return this.runtime.handleStageAttachmentChunk(request)
  }
  handleProjectPublicationCardDecision(
    request: ProjectPublicationCardDecisionRequest,
  ): Promise<ProjectPublicationCardDecisionResponse> {
    return this.runtime.handleProjectPublicationCardDecision(request)
  }
  handleRouteCommand(request: RouteCommandRequest): Promise<RouteCommandResponse> {
    return this.runtime.handleRouteCommand(request)
  }

  handleAuthorizeResult(request: AuthorizeResultRequest): Promise<AuthorizeResultResponse> {
    return this.runtime.handleAuthorizeResult(request)
  }

  handleSyncGroupAudience(request: SyncGroupAudienceRequest): Promise<SyncGroupAudienceResponse> {
    return this.runtime.handleSyncGroupAudience(request)
  }

  handleSettleResult(request: SettleResultRequest): Promise<SettleResultResponse> {
    return this.runtime.handleSettleResult(request)
  }
  handleGetDelivery(request: GetDeliveryRequest) { return this.runtime.handleGetDelivery(request) }
  handleCancelDelivery(request: CancelDeliveryRequest) { return this.runtime.handleCancelDelivery(request) }
  handleGetApprovalContext(request: GetApprovalContextRequest) { return this.runtime.handleGetApprovalContext(request) }
  handlePublicationAction(request: PublicationActionRequest): Promise<PublicationActionResponse> {
    return this.runtime.handlePublicationAction(request)
  }
  handleGroupBindingChallenge(request: GroupBindingChallengeRequest): Promise<GroupBindingChallengeResponse> {
    return this.runtime.handleGroupBindingChallenge(request)
  }
  handleParticipantVerificationChallenge(
    request: ParticipantVerificationChallengeRequest,
  ): Promise<ParticipantVerificationChallengeResponse> {
    return this.runtime.handleParticipantVerificationChallenge(request)
  }
  handleClientDisconnected() { return this.runtime.handleClientDisconnected() }

  handleListInteractions(request: ListInteractionsRequest): Promise<ListInteractionsResponse> {
    return Promise.resolve({ id: request.id, type: 'list_interactions_ack', deliveryKey: request.deliveryKey,
      approvals: [...this.approvals.list(request.deliveryKey, request.operatorId)],
      questions: this.questions.list(request.deliveryKey, request.operatorId).map(card => ({ ...card, questions: [...card.questions] })),
    })
  }

  async handleAnswerInteraction(request: AnswerInteractionRequest): Promise<AnswerInteractionResponse> {
    let accepted = false
    if (request.response.kind === 'approval') {
      if (this.approvals.list(request.deliveryKey, request.operatorId).some(card => card.actionId === request.actionId)) {
        accepted = await this.approvals.answer(brandString<ApprovalActionId>(request.actionId), request.actor,
          request.operatorId, request.response.decision)
      }
    } else if (this.questions.list(request.deliveryKey, request.operatorId).some(card => card.actionId === request.actionId)) {
      accepted = await this.questions.answer(brandString<QuestionActionId>(request.actionId), request.actor,
        request.operatorId, request.response.answer)
    }
    return { id: request.id, type: 'answer_interaction_ack', accepted }
  }
}
