/**
 * Durable Feishu ingress, isolated tenant delivery, and human interaction helpers.
 * Runtime and ingress Cordis plugins use the explicit /runtime and /ingress entries.
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu
 */

export type {
  FeishuAppId,
  FeishuTenantId,
  FeishuChatId,
  FeishuSenderId,
  FeishuEventId,
  OperatorId,
  TargetTenantId,
  ImDeliveryKey,
  ResolvedApprovalContext,
  IncomingImMessage,
  IngressAcceptResult,
  IngressDurableAcceptor,
} from './types.ts'

export {
  parseFeishuAppId,
  parseFeishuTenantId,
  parseFeishuChatId,
  parseFeishuSenderId,
  parseFeishuEventId,
  parseOperatorId,
  parseTargetTenantId,
} from './types.ts'

export {
  mintImSessionRequestId,
  createImPromptSource,
  encodeDeliveryKey,
} from './source.ts'

export {
  encodeIngressDeliveryKey,
  parseIngressDeliveryKey,
  type FeishuSenderIds,
  type IngressDeliveryIdentity,
} from './delivery-identity.ts'

export {
  resolveApprovalContext,
  type ApprovalTargetQuery,
} from './approval-context.ts'

export {
  IM_SCHEMA_VERSION,
  INGRESS_DOMAIN_NAME,
  TENANT_RECEIPT_DOMAIN_NAME,
  operatorBindingSchema,
  ingressDeliverySchema,
  tenantReceiptSchema,
  ingressDomainSpec,
  tenantReceiptDomainSpec,
  encodeOperatorBindingKey,
  IngressStorage,
  TenantReceiptStorage,
  reconcileDelivery,
  type OperatorBindingRecord,
  type IngressDeliveryRecord,
  type TenantReceiptRecord,
  type DeliveryReconciliationResult,
} from './storage.ts'

export {
  IPC_PROTOCOL_VERSION,
  ipcServerMessageSchema,
  MAX_FRAME_BYTES,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_HANDSHAKE_TIMEOUT_MS,
  NdjsonLineBuffer,
  TenantIpcSession,
  TenantIpcServer,
  TenantIpcClient,
  IpcNotAdmittedError,
  isNotAdmitted,
  isRecoverableWriterBusy,
  isRecoverableDispatchBusy,
  IpcAdmissionRejectedError,
  isAdmissionRejected,
  type IpcFrame,
  type InitRequest,
  type InitResponse,
  type SubmitDeliveryRequest,
  type SubmitDeliveryResponse,
  type GetDeliveryRequest,
  type GetDeliveryResponse,
  type CancelDeliveryRequest,
  type CancelDeliveryResponse,
  type GetApprovalContextRequest,
  type GetApprovalContextResponse,
  type PingRequest,
  type PongResponse,
  type ErrorResponse,
  groupBindingChallengeRequestSchema,
  groupBindingChallengeResponseSchema,
  type GroupBindingChallengeRequest,
  type GroupBindingChallengeResponse,
  type IpcClientMessage,
  type IpcServerMessage,
  type TenantRuntimeIpcHandler,
} from './ipc.ts'

export {
  TenantRuntimeService,
  type AgentSessionProvider,
  type TenantRuntimeConfig,
  type ChecklistFlowRuntimeHooks,
  type PinnedSessionExecution,
} from './runtime-service.ts'

export {
  IngressService,
  type TenantIpcClientProvider,
  type IngressConfig,
  type ImReplySender,
  type PrivateDmVerifier,
  type FirstDmPairingIntake,
  ingressConfigSchema,
} from './ingress.ts'

export { ImWriterLease } from './writer-lease.ts'

export { normalizeFeishuMessage, type FeishuNormalizerOptions } from './feishu-normalizer.ts'

export {
  FeishuOutboundClient,
  FeishuAmbiguousTimeoutError,
  FeishuOutboundError,
  type FeishuOutboundConfig,
  type FeishuSendTextRequest,
  type FeishuSendTextResult,
  type HttpFetchFn,
} from './feishu-outbound.ts'

export {
  OWNER_NOTICE_DOMAIN_NAME,
  OWNER_NOTICE_SCHEMA_VERSION,
  OWNER_NOTICE_MAX_LENGTH,
  MAX_HANDOFF_ENVELOPE_BYTES,
  OWNER_NOTICE_CAPABILITY_VERSION,
  ownerNoticesCapability,
  ownerNoticeKindSchema,
  ownerNoticeStatusSchema,
  ownerNoticeRecordSchema,
  conversationThreadSchema,
  handoffNoticeEnvelopeSchema,
  ownerNoticePluginConfigSchema,
  ownerNoticeDomainSpec,
  InvalidOwnerRouteError,
  assertTrustedHandoffDirectory,
  formatOwnerNoticeId,
  sanitizeNoticeDisplayText,
  resolveAuthenticatedOwnerRoute,
  OwnerNoticeStorage,
  OwnerNoticeDispatcher,
  OwnerNoticeHandoffService,
  type OwnerNoticeKind,
  type OwnerNoticeStatus,
  type OwnerNoticeRecord,
  type ConversationThreadRecord,
  type HandoffNoticeEnvelope,
  type OwnerNoticePluginRawConfig,
  type OwnerNoticePluginConfig,
  type FeishuNoticeTextSender,
  type ExpectedOwnerBinding,
  type EnqueueOwnerNoticeInput,
  type OwnerNoticeHandoffServiceOptions,
  type OwnerNoticePollSummary,
} from './owner-notice.ts'

export {
  identifierFamilies,
  personKey,
  parseVerifiedPerson,
  authorizePrivateTask,
  TaskAdmissionError,
  type IdentifierFamily,
  type VerifiedPerson,
  type BoundAssistantRoute,
} from './person-identity.ts'

export {
  ProjectPublisher,
  ProjectPublishError,
  confineTaskPath,
  canonicalDraft,
  readSnapshotManifest,
  type ProjectShare,
  type PublishedVersion,
  type SnapshotManifest,
  type PinnedTaskPaths,
} from './project-publication.ts'

export {
  taskStates,
  sendStates,
  taskDomainSpec,
  TaskAuthority,
  type TaskAuthorityOpenOptions,
  type TaskRecord,
  type ProjectGrantRecord,
  type TaskCommand,
  type TaskCommandResult,
} from './task-authority.ts'

export {
  decideTaskTool,
  PRIVATE_PILOT_TOOLS,
  TEAM_LEAD_PILOT_TOOLS,
  TEAM_SEAT_PILOT_TOOLS,
  type TaskToolDecision,
  type TaskToolRole,
} from './task-tool-gate.ts'

export {
  DISALLOWED_IM_AGENT_PRESETS,
  ImDisallowedPresetError,
  isDisallowedImAgentPreset,
  tenantConversationDomainSpec,
  type ConversationRecord,
} from './session-provider.ts'

export {
  selectRecallSessions,
  recallExcerpt,
  recallQuery,
  linesFromEvents,
  type RecallCandidate,
  type RecallHit,
} from './private-recall.ts'

export {
  teamDomainSpec,
  TeamExecution,
  type TeamTaskRecord,
  type TeamRosterConfig,
  type ParticipantRoomView,
  type TeamRoomProjection,
} from './team-execution.ts'

export {
  assessGroupAudience,
  composeGroupAudience,
  readAudienceFile,
  groupMembershipObservationSchema,
  type GroupAudienceSnapshot,
  type GroupMembershipObservation,
} from './group-audience.ts'

export {
  ParticipantRoomTlsServer,
  participantRoomTlsConfigSchema,
  type ParticipantRoomTlsRawConfig,
  type ParticipantRoomTlsConfig,
} from './participant-room-tls.ts'

export {
  RemoteParticipantRoomClient,
  participantRoomEndpointUrlSchema,
  participantRoomRemoteConfigSchema,
  sha256FingerprintSchema,
  type ParticipantRoomRemoteRawConfig,
  type ParticipantRoomRemoteConfig,
} from './participant-room-client.ts'

export {
  approvalPromptStateSchema,
  approvalChannelBindingSchema,
  consumedCallbackRecordSchema,
  publicationDenialCodeSchema,
  publicationStateSchema,
  textPublicationConfigSchema,
  textPublicationRecordSchema,
  createVerifiedPerson,
  deriveApprovalPromptIdempotencyKey,
  derivePublicationBindingDigest,
  derivePublicationIdempotencyKey,
  encodePublicationPersonKey,
  encodePublicationScopeKey,
  hashSummaryText,
  parseProjectCode,
  parsePublicationApprovalId,
  parsePublicationId,
  parsePublicationIdempotencyKey,
  parsePublicationPersonId,
  parsePublicationPromptIdempotencyKey,
  parsePublicationTaskId,
  parseResultVersion,
  parseSnapshotVersion,
  type ApprovalPromptState,
  type ConsumedCallbackRecord,
  type DestinationAudienceSnapshot,
  type DestinationMember,
  type LiveTaskPublicationSnapshot,
  type ManagerApprovalCallback,
  type ProjectCode,
  type PublicationApprovalId,
  type PublicationAudienceResolver,
  type PublicationChatKind,
  type PublicationContentRequest,
  type PublicationDenialCode,
  type PublicationDestination,
  type PublicationGrantDirectory,
  type PublicationId,
  type PublicationIdempotencyKey,
  type PublicationPersonId,
  type PublicationPromptIdempotencyKey,
  type PublicationSendSerializer,
  type PublicationSettlement,
  type PublicationSourceReadabilityChecker,
  type PublicationState,
  type PublicationTaskId,
  type PublicationTaskReader,
  type PublicationTextSender,
  type ResultVersion,
  type SnapshotVersion,
  type TextPublicationConfig,
  type TextPublicationRecord,
  type TextPublicationSendOutcome,
  type TextPublicationSendRequest,
  type VerifiedPerson as PublicationVerifiedPerson,
} from './publication-types.ts'

export {
  evaluateLivePublicationAuthorization,
  validatePublicationContent,
  verifyApprovalChannelAuthorization,
  verifyManagerApprovalCallback,
  type ApprovalChannelAuthorizationResult,
  type CallbackVerificationResult,
  type ContentValidationResult,
  type LivePublicationAuthorizationInput,
  type LivePublicationAuthorizationResult,
} from './publication-policy.ts'

export {
  PUBLICATION_SCHEMA_VERSION,
  PUBLICATION_DOMAIN_NAME,
  PublicationStorageError,
  TextPublicationStorage,
  textPublicationDomainSpec,
} from './publication-storage.ts'

export {
  ManagerTextPublicationWorkflow,
  type DispatchPublicationResult,
  type ManagerDecisionResult,
  type ManagerTextPublicationWorkflowDeps,
  type ReconcileUncertainApprovalPromptInput,
  type ReconcileUncertainApprovalPromptResult,
  type RequestPublicationResult,
  type RequestTextPublicationInput,
  type SettleUncertainDeliveryInput,
  type SettleUncertainDeliveryResult,
} from './publication-workflow.ts'

export {
  FEISHU_CARD_ELEMENT_TEXT_CEILING,
  FEISHU_CARD_MAX_BYTES_CEILING,
  PUBLICATION_APPROVAL_CARD_KIND,
  buildPublicationApprovalCard,
  isPublicationApprovalCardAction,
  publicationCardActionValueSchema,
  type PublicationCardLimits,
  type BuildPublicationCardResult,
  type PublicationCardActionValue,
} from './publication-card.ts'

export {
  FeishuPublicationCardAdapter,
  parseAuthenticatedPublicationCardEvent,
  publicationCardAdapterConfigSchema,
  type AuthenticatedPublicationCardEvent,
  type FeishuPublicationCardAdapterDeps,
  type HandlePublicationCardActionResult,
  type ParseAuthenticatedCallbackResult,
  type PublicationCanonicalPersonResolver,
  type PublicationCardAdapterConfig,
  type PublicationCardParseErrorCode,
  type PublicationCardPublisher,
  type PublicationCardSendOptions,
  type PublishApprovalPromptErrorCode,
  type PublishApprovalPromptResult,
  type ResolvedAuthenticatedCallbackActor,
} from './publication-card-adapter.ts'

export {
  activeDmBindingSchema,
  parseStage3Command,
  publicationActionRequestSchema,
  publicationActionResponseSchema,
  publicationActionResultSchema,
  publicationActionSchema,
  type ActiveDmBinding,
  type PublicationAction,
  type PublicationActionRequest,
  type PublicationActionResponse,
  type PublicationActionResult,
  type Stage3Command,
} from './publication-protocol.ts'

export {
  RuntimePublicationService,
  runtimePublicationConfigSchema,
  type RuntimePublicationConfig,
  type RuntimePublicationRawConfig,
  type RuntimePublicationServiceDeps,
} from './publication-runtime.ts'

export {
  PublicationIngressBridge,
  ingressPublicationConfigSchema,
  type IngressPublicationConfig,
  type IngressPublicationRawConfig,
  type PublicationIngressBridgeDeps,
  type PublicationTenantClient,
} from './publication-ingress.ts'

export {
  EX_CONFIG,
  systemdNotifyConfigSchema,
  resolveWatchdogIntervalMs,
  SystemdNotifier,
  type SystemdNotifyRawConfig,
  type SystemdNotifyConfig,
  type SystemdNotifyTransport,
  type SystemdNotifyEnvironment,
} from './systemd-notify.ts'

export {
  lifecycleLedgerConfigSchema,
  readCgroupMemory,
  readDiskSpace,
  LifecycleLedger,
  type LifecycleLedgerRawConfig,
  type LifecycleLedgerConfig,
  type ResourceSnapshot,
  type LifecycleBootRecord,
  type UncleanExitRecord,
  type LifecycleLedgerSnapshot,
  type CgroupMemoryReading,
  type DiskSpaceReading,
  type LifecycleLedgerProbes,
} from './lifecycle-ledger.ts'

export {
  operatorSocketConfigSchema,
  classifyOutboxError,
  formatRedactedOutbox,
  OperatorSocketServer,
  type OperatorSocketRawConfig,
  type OperatorSocketConfig,
  type RedactedHealthSnapshot,
  type RedactedOutboxErrorCode,
  type RedactedOutboxEntry,
  type RedactedOutboxSnapshot,
  type OperatorSocketSnapshotProvider,
} from './operator-socket.ts'

export {
  GatewayConfigError,
  gatewayPluginConfigSchema,
  createInProcessTenantClient,
  type ImGatewayHandle,
  type ImGatewayExternalFixture,
  type GatewayPluginRawConfig,
  type GatewayPluginConfig,
  type GatewayPluginDependencies,
} from './gateway-plugin.ts'

export {
  DEFAULT_M1_TO_M0_ROLLBACK_UNITS,
  CutoverRefusalError,
  cleanDestinationRollbackOptionsSchema,
  preflightCleanDestinationRollback,
  executeCleanDestinationRollback,
  type CutoverRefusalCode,
  type CleanDestinationRollbackRawOptions,
  type CleanDestinationRollbackOptions,
  type CutoverSystemdInspector,
  type CleanDestinationPreflightSummary,
  type CleanDestinationRollbackResult,
} from './cutover-rollback.ts'

export {
  SUPPORTED_STANDING_TEAM_IDS,
  STANDING_TEAM_DEFINITIONS,
  standingTeamDefinition,
  standingTeamSeats,
  isSupportedStandingTeamId,
  dispatchTargetSchema,
  groupToDmBindingEntrySchema,
  groupToDmConfigSchema,
  dispatchTargetKey,
  formatDispatchTargetLabel,
  type SupportedStandingTeamId,
  type DispatchTarget,
  type GroupToDmBindingEntry,
  type GroupToDmRawConfig,
  type GroupToDmConfig,
} from './dispatch-target.ts'

export {
  PRIVATE_DM_BINDING_DOMAIN_NAME,
  PRIVATE_DM_BINDING_SCHEMA_VERSION,
  privateDmBindingDomainSpec,
  PrivateDmBindingAuthority,
  PrivateDmBindingConflictError,
  type PrivateDmBindingSource,
  type PrivateDmBindingNamespace,
} from './dm-binding-authority.ts'

export {
  GROUP_DM_DOMAIN_NAME,
  GROUP_DM_SCHEMA_VERSION,
  privateDmBindingRecordSchema,
  groupDmDispatchRecordSchema,
  observedGroupChatRecordSchema,
  groupDmDomainSpec,
  encodePrivateDmBindingKey,
  formatUnpairedPairingGuidance,
  formatBoundedGroupStatus,
  GroupDmRouter,
  type PrivateDmBindingRecord,
  type GroupDmDispatchRecord,
  type ObservedGroupChatRecord,
  type GroupDmAdmissionDecision,
  type GroupDmSendAuthorization,
  type SelfServiceBindingActivationResult,
} from './group-dm-routing.ts'

export {
  SCHEDULED_DISPATCH_DOMAIN_NAME,
  SCHEDULED_DISPATCH_SCHEMA_VERSION,
  DEFAULT_SCHEDULED_DISPATCHER_ID,
  scheduledTimingSchema,
  scheduledDispatchRuleSchema,
  scheduledDispatchesConfigSchema,
  scheduledBindingRecordSchema,
  scheduledOccurrenceStatusSchema,
  scheduledOccurrenceRecordSchema,
  scheduledDispatchDomainSpec,
  encodeScheduledOccurrenceKey,
  ScheduledDispatchController,
  type ScheduledDispatchRule,
  type ScheduledDispatchesRawConfig,
  type ScheduledDispatchesConfig,
  type ScheduledBindingRecord,
  type ScheduledOccurrenceStatus,
  type ScheduledOccurrenceRecord,
  type ScheduledOutboundRequest,
  type ScheduledOutboundSink,
  type ScheduledTargetExecutor,
} from './scheduled-dispatch.ts'

export {
  FIRST_DM_PAIRING_DOMAIN_NAME,
  FIRST_DM_PAIRING_SCHEMA_VERSION,
  accessRequestStatusSchema,
  accessRequestRecordSchema,
  processedPairingOutcomeSchema,
  processedPairingEventSchema,
  firstDmPairingDomainSpec,
  parseAccessRequestCommand,
  parseOwnerAccessDecisionCommand,
  buildAccessRequestApprovalCard,
  buildAccessRequestSettledCard,
  SelfServicePairingService,
  type AccessRequestStatus,
  type AccessRequestRecord,
  type ProcessedPairingOutcome,
  type ProcessedPairingEventRecord,
  type PairedBindingActivationOutcome,
  type ApprovalCommitStep,
  type ApprovalReconciliationSummary,
  type PersistPairedOperatorBindingInput,
  type FirstDmPairingGatewayDeps,
  type UnboundDmPairingResult,
  type BoundDmPairingResult,
  type AccessRequestDecisionResult,
  type SelfServicePairingServiceOptions,
} from './first-dm-pairing.ts'

export {
  CLOUD_PUBLISH_PROTOCOL_VERSION,
  CLOUD_RELEASE_MANIFEST_VERSION,
  SUPPORTED_CLOUD_PUBLISH_PROTOCOL_VERSIONS,
  SUPPORTED_CLOUD_RELEASE_MANIFEST_VERSIONS,
  DEFAULT_CLOUD_RELEASE_LIMITS,
  cloudReleaseIssueCodeSchema,
  cloudReleaseIssueSchema,
  cloudModelRouteSchema,
  cloudSkillRequirementSchema,
  cloudAudiencePersonSchema,
  cloudReleaseFileEntrySchema,
  cloudReleaseSeatSchema,
  cloudDesiredAudienceSchema,
  cloudReleaseDispatchTargetSchema,
  cloudReleaseManifestSchema,
  cloudReleaseLimitsSchema,
  linuxCapabilityInventorySchema,
  cloudSeatValidationSummarySchema,
  cloudReleaseValidationReportSchema,
  negotiateCloudPublishProtocol,
  isSafeRelativeReleasePath,
  validateModelCredentialRefFormat,
  detectForbiddenManifestFields,
  classifyLocalOnlyCapability,
  computeCloudReleaseManifestDigest,
  createLinuxCapabilityInventory,
  validateCloudReleaseManifest,
  deriveCloudReleaseFromLocalAuthoring,
  toRuntimeDispatchTarget,
  toVerifiedAudiencePerson,
  type CloudReleaseIssueCode,
  type CloudReleaseIssue,
  type CloudModelRoute,
  type CloudSkillRequirement,
  type CloudAudiencePerson,
  type CloudReleaseFileEntry,
  type CloudReleaseSeat,
  type CloudDesiredAudience,
  type CloudReleaseDispatchTarget,
  type CloudReleaseManifest,
  type LinuxCapabilityInventory,
  type CloudReleaseValidationReport,
  type ProtocolNegotiationResult,
  type ValidateCloudReleaseOptions,
  type AuthoredCapabilityPolicyLike,
  type AuthoredEmployeeProfileLike,
  type AuthoredTeamSeatLike,
  type AuthoredStandingTeamLike,
  type SeatPublishOverride,
  type DeriveCloudReleaseInput,
  type DerivedCloudRelease,
} from './cloud-release.ts'

export {
  CLOUD_DEPLOYMENT_SCHEMA_VERSION,
  CLOUD_DEPLOYMENT_DOMAIN_NAME,
  deploymentRevisionStatusSchema,
  deploymentRevisionRecordSchema,
  deploymentGenerationRecordSchema,
  activeDeploymentStateSchema,
  groupBindingChallengeStatusSchema,
  feishuGroupRecipientPolicySchema,
  boundFeishuGroupRouteSchema,
  releasedFeishuAppRecordSchema,
  cloudFeishuListenerSnapshotSchema,
  cloudAuditLogEntrySchema,
  pinnedDeliveryRecordSchema,
  redactedGroupBindingChallengeSchema,
  cloudDeploymentDomainSpec,
  CloudDeploymentError,
  CloudDeploymentStore,
  extractGroupChallengeCode,
  resolvePublishedSeatAllowedTools,
  type AdminAuthRecord,
  type AdminTokenRecord,
  type DeploymentRevisionStatus,
  type DeploymentRevisionRecord,
  type DeploymentGenerationRecord,
  type PendingActivationRecord,
  type ActiveDeploymentState,
  type GroupBindingChallengeRecord,
  type BoundFeishuGroupRoute,
  type ReleasedFeishuAppRecord,
  type CloudFeishuListenerSnapshot,
  type IngressFeishuListenerStatus,
  type CloudAuditLogEntry,
  type PinnedDeliveryRecord,
  type PinnedManifestExecution,
  type CloudDeploymentErrorCode,
  type IngressRoutePrepareCommand,
  type IngressRouteCommitCommand,
  type IngressRouteCoordinator,
  type RedactedGroupBindingChallenge,
  type InitialDeploymentSeed,
  type CloudDeploymentStoreOptions,
  type AuthenticatedAdmin,
  type StagedFileInput,
  type ActivationTestHooks,
} from './cloud-deployment-store.ts'

export {
  ResidentAdminTlsServer,
  residentAdminTlsConfigSchema,
  type ResidentAdminTlsRawConfig,
  type ResidentAdminTlsConfig,
} from './admin-tls.ts'

export {
  RemoteResidentAdminClient,
  ResidentAdminClientError,
  residentAdminRemoteConfigSchema,
  type ResidentAdminRemoteRawConfig,
  type ResidentAdminRemoteConfig,
  type ResidentAdminInspectSnapshot,
} from './admin-client.ts'

export {
  INGRESS_DEPLOYMENT_ROUTE_DOMAIN_NAME,
  INGRESS_DEPLOYMENT_ROUTE_SCHEMA_VERSION,
  ROUTE_IPC_PROTOCOL_VERSION,
  ingressDeploymentRouteDomainSpec,
  IngressDeploymentRouteStore,
  IngressRouteIpcError,
  IngressRouteIpcServer,
  IngressRouteIpcClient,
  verifyRouteIpcSocket,
  type IngressGenerationSnapshot,
  type IngressTenantRouteState,
  type IngressPreparedRequestRecord,
  type IngressFeishuListenerHooks,
  type RouteIpcServerFaultHooks,
  type RouteIpcSocketServerPolicy,
  type RouteIpcSocketClientPolicy,
} from './ingress-route-state.ts'

export type { GroupBindingChallengeIntake } from './ingress.ts'
export type { ImIngressExternalFixture } from './ingress-plugin.ts'
