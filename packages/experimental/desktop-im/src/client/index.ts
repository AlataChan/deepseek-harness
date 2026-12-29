/** Settings navigation entry for the fork-owned desktop IM integration. */
import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type {} from '@deepseek-ai/dsh-experimental-client-ui-assistants/types'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { z } from 'zod'
import { snapshotSchema } from '../schema.ts'
import {
  cloudActivateResultSchema,
  cloudAdminChallengeBeginResultSchema,
  cloudArtifactImportResultSchema,
  cloudArtifactVersionClientSchema,
  cloudAuthorizedTaskClientSchema,
  cloudCapabilityStatusClientSchema,
  cloudClarificationAnswerResultClientSchema,
  cloudClarificationClientSchema,
  cloudContinuationRecordClientSchema,
  type CloudContinuationRecordClient,
  cloudConnectorPreviewClientSchema,
  cloudConnectorResourceClientSchema,
  cloudConnectorWriteBrokerContextSchema,
  cloudConnectorWriteClientSchema,
  cloudDingTalkOrgStatusClientSchema,
  cloudFirstAdminBeginResultSchema,
  cloudGroupBindingBeginResultSchema,
  cloudGroupBindingConfirmResultSchema,
  cloudGroupChallengeClientSchema,
  cloudInspectResultSchema,
  cloudInviteClaimResultSchema,
  cloudInviteInspectResultSchema,
  cloudOrgConnectionSummarySchema,
  cloudPhaseCReadinessClientSchema,
  cloudPhaseDReadinessClientSchema,
  cloudPreflightResultSchema,
  cloudProjectPublicationBrokerContextSchema,
  cloudProjectPublicationRecordClientSchema,
  cloudPublicationInboxResultSchema,
  cloudPublicationRequestClientSchema,
  cloudPublicationRequestSubmitResultSchema,
  cloudReleaseOwnershipResultSchema,
  cloudScheduleClientSchema,
  cloudScheduleOccurrenceClientSchema,
  cloudStageResultSchema,
  cloudValidationReportClientSchema,
  publishCandidateSchema,
  residentAdminStatusSchema,
  workspaceReleaseFileListResultSchema,
} from '../cloud-publish-schema.ts'
import {
  DesktopImActionError,
  FeishuQrActionError,
  ImSettings,
  WorkspacePermissionsError,
  type FeishuQrFailure,
  type ImSettingsActions,
  feishuQrFailureKeys,
} from './ImSettings.tsx'
import { ImDirectoryPicker, ImShellOverlay } from './ImDirectoryPicker.tsx'
import { CloudReviewedFilesMismatchError } from './CloudReleaseReviewForm.tsx'
import type { ResidentCloudActions } from './ResidentPublishPanel.tsx'
import { createWindowNativeAdminBroker } from './native-broker.ts'
import {
  EmployeeCloudPublishSlot,
  StandingTeamCloudPublishSlot,
  type CloudEntitySlotInjected,
} from './CloudEntitySlotActions.tsx'
import { SharedEmployeeActionError, SharedEmployeeDirectoryEntry, type SharedEmployeeActions } from './SharedEmployeeDirectory.tsx'
import {
  sharedEmployeeCatalogSchema, sharedEmployeePublishResultSchema, sharedEmployeeChatSchema, sharedEmployeeChatsSchema,
} from '../shared-employee-schema.ts'
import { ImNotices } from './ImToast.tsx'
import { NS, en, zh, type ImLocaleKey } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap { 'desktop-im': ImLocaleKey }
}
/** Browser services needed by the Settings contribution. */
export const inject = ['slots', 'locale', 'connection', 'uiWorkspace']

class CloudRpcActionError extends Error {
  readonly code: string
  readonly details: object

  constructor(message: string, code: string, details: object) {
    super(message)
    this.name = 'CloudRpcActionError'
    this.code = code
    this.details = details
  }
}

const CLOUD_ENROLLMENT_CHANGED_EVENT = 'dsh:cloud-enrollment-changed'

/** Structured Host refusal codes for Feishu/Lark QR onboarding mapped to closed Client categories. */
const FEISHU_QR_FAILURE_CODES: ReadonlyMap<string, FeishuQrFailure> = new Map([
  ['desktopIm/provider-unconfigured', 'provider-unconfigured'],
  ['desktopIm/feishu-qr-pending-exists', 'pending-exists'],
  ['desktopIm/feishu-qr-pairing-active', 'pairing-active'],
  ['desktopIm/feishu-qr-network', 'network'],
])

function notifyCloudEnrollmentChanged(): void {
  if (
    typeof window !== 'undefined'
    && typeof window.dispatchEvent === 'function'
    && typeof CustomEvent === 'function'
  ) {
    window.dispatchEvent(new CustomEvent(CLOUD_ENROLLMENT_CHANGED_EVENT))
  }
}

/** Register the settings section and shell notification host.
 * @param ctx - Client plugin lifetime; registration disappears on disposal.
 */
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'desktop-im: dictionaries')
  const t = ctx.locale.bind(NS)
  const connection = ctx.get('connection') as ConnectionHandle
  const call = async (method: string, args: object, signal?: AbortSignal): Promise<unknown> => {
    let result: Awaited<ReturnType<ConnectionHandle['rpc']['call']>>
    try {
      result = await connection.rpc.call('/api', method, { args }, signal)
    } catch (error) {
      if (error instanceof Error && /timed out/i.test(error.message)) {
        throw new DesktopImActionError('timeout')
      }
      throw error
    }
    if (!result.ok) {
      const code = result.error.code
      if (code === 'desktopIm/ownership-busy') throw new DesktopImActionError('ownership-busy')
      if (code === 'desktopIm/bootstrap-failed') throw new DesktopImActionError('bootstrap-failed')
      if (
        code === 'desktopIm/workspace-permissions-insecure'
        && 'cwd' in result.error.details
        && 'modeOctal' in result.error.details
        && typeof result.error.details.cwd === 'string'
        && typeof result.error.details.modeOctal === 'string'
      ) {
        throw new WorkspacePermissionsError(result.error.details.cwd, result.error.details.modeOctal)
      }
      const qrFailure = FEISHU_QR_FAILURE_CODES.get(code)
      if (qrFailure !== undefined) throw new FeishuQrActionError(qrFailure)
      if (code === 'desktopIm/cloud-reviewed-files-mismatch') {
        throw new CloudReviewedFilesMismatchError(result.error.message || t('cloudReviewFilesChangedRescan'))
      }
      if (
        code === 'desktopIm/cloud-admin-rejected'
        && 'code' in result.error.details
        && result.error.details.code === 'LOOPBACK_CONNECTION_REFUSED'
      ) {
        throw new CloudRpcActionError(t('cloudLoopbackUnavailable'), code, result.error.details)
      }
      if (code === 'desktopIm/cloud-admin-rejected' && method.includes('SharedEmployee') && 'code' in result.error.details) {
        const localized = SharedEmployeeActionError.from(result.error.details.code, t)
        if (localized) throw localized
      }
      if (code === 'desktopIm/cloud-shared-unavailable') {
        throw new CloudRpcActionError(t('sharedUpgrade'), code, result.error.details)
      }
      if (code.startsWith('desktopIm/cloud-') || code.startsWith('workspace/') || code.startsWith('session/')) {
        throw new CloudRpcActionError(result.error.message || t('cloudActionError'), code, result.error.details)
      }
      throw new DesktopImActionError('failed')
    }
    return result.value
  }
  const notices = new ImNotices()
  const operate = async (method: string, args: object, success: ImLocaleKey) => {
    try { const row = snapshotSchema.parse(await call(`desktopIm/${method}`, args)); notices.show(success); return row }
    catch (error) {
      // ChannelCard renders the inline 0700 repair card; a generic failure toast would contradict it.
      if (!(error instanceof WorkspacePermissionsError)) {
        notices.show(error instanceof FeishuQrActionError ? feishuQrFailureKeys[error.reason] : 'failed')
      }
      throw error
    }
  }
  const getOrgStatus = async (signal?: AbortSignal) => cloudOrgConnectionSummarySchema.parse(
    await call('desktopIm/getCloudOrgConnectionStatus', {}, signal),
  )
  const picker = new ImDirectoryPicker()
  ctx.effect(() => ctx.slots.subscribe('settings.workspace.directoryFlow', () => {
    if (!ctx.slots.entries('settings.workspace.directoryFlow').length) picker.finish(null)
  }), 'desktop-im: directory chooser disposal')
  const pickDirectory = () => {
    if (ctx.slots.entries('settings.workspace.directoryFlow').length === 0) {
      return Promise.reject(new Error(t('cloudDirectoryPickerUnavailable')))
    }
    return picker.pick()
  }
  const shared: SharedEmployeeActions = {
    list: async signal => sharedEmployeeCatalogSchema.parse(await call('desktopIm/listSharedEmployees', {}, signal)),
    publish: async input => sharedEmployeePublishResultSchema.parse(await call('desktopIm/publishSharedEmployee', { input })),
    chats: async employeeId => sharedEmployeeChatsSchema.parse(await call('desktopIm/listSharedEmployeeChats', { employeeId })),
    read: async input => sharedEmployeeChatSchema.parse(await call('desktopIm/readSharedEmployeeChat', { input })),
    send: async input => sharedEmployeeChatSchema.parse(await call('desktopIm/sendSharedEmployeeMessage', { input })),
  }
  const broker = createWindowNativeAdminBroker()
  const getCapabilityStatus = async (signal?: AbortSignal) => {
    const value = await call('desktopIm/getCloudCapabilityStatus', {}, signal)
    return value === null || value === undefined ? null : cloudCapabilityStatusClientSchema.parse(value)
  }
  const getPhaseCReadiness = async (signal?: AbortSignal) => {
    const value = await call('desktopIm/getCloudPhaseCReadiness', {}, signal)
    return value === null || value === undefined ? null : cloudPhaseCReadinessClientSchema.parse(value)
  }
  const getPhaseDReadiness = async (signal?: AbortSignal) => {
    const value = await call('desktopIm/getCloudPhaseDReadiness', {}, signal)
    return value === null || value === undefined ? null : cloudPhaseDReadinessClientSchema.parse(value)
  }
  const getDingTalkStatus = async (signal?: AbortSignal) => cloudDingTalkOrgStatusClientSchema.parse(
    await call('desktopIm/getCloudDingTalkStatus', {}, signal),
  )
  const cloudActions = {
    shared,
    pickDirectory,
    getCapabilityStatus,
    getPhaseCReadiness,
    getPhaseDReadiness,
    getDingTalkStatus,
    getStatus: async signal => residentAdminStatusSchema.parse(await call('desktopIm/getResidentAdminStatus', {}, signal)),
    configureEndpoint: async (input) => {
      const status = residentAdminStatusSchema.parse(await call('desktopIm/configureResidentAdmin', { input }))
      notifyCloudEnrollmentChanged()
      return status
    },
    probeServer: async () => z.object({
      protocolVersion: z.number().int().positive(),
      status: residentAdminStatusSchema,
    }).parse(await call('desktopIm/probeResidentAdmin', {})),
    enroll: async (input) => {
      const status = residentAdminStatusSchema.parse(await call('desktopIm/enrollResidentAdmin', { input }))
      notifyCloudEnrollmentChanged()
      return status
    },
    rotateToken: async label => residentAdminStatusSchema.parse(
      await call('desktopIm/rotateResidentAdminToken', label === undefined ? {} : { label }),
    ),
    listCandidates: async signal => z.array(publishCandidateSchema).parse(
      await call('desktopIm/listPublishCandidates', {}, signal),
    ),
    preflight: async input => cloudPreflightResultSchema.parse(await call('desktopIm/preflightCloudRelease', { input })),
    validateOnServer: async input => z.object({
      desktopPreflight: cloudValidationReportClientSchema,
      linuxValidation: cloudValidationReportClientSchema,
    }).parse(await call('desktopIm/validateCloudReleaseOnServer', { input })),
    stage: async input => cloudStageResultSchema.parse(await call('desktopIm/stageCloudRelease', { input })),
    activate: async (input) => {
      const result = cloudActivateResultSchema.parse(await call('desktopIm/activateCloudRelease', { input }))
      notifyCloudEnrollmentChanged()
      return result
    },
    rollback: async (input) => {
      const result = cloudActivateResultSchema.parse(await call('desktopIm/rollbackCloudRelease', { input }))
      notifyCloudEnrollmentChanged()
      return result
    },
    inspect: async () => cloudInspectResultSchema.parse(await call('desktopIm/inspectResidentService', {})),
    transferLocalOwnership: async appId => residentAdminStatusSchema.parse(
      await call('desktopIm/transferLocalFeishuOwnership', { appId }),
    ),
    releaseCloudOwnership: async (appId, releaseRequestId) => cloudReleaseOwnershipResultSchema.parse(
      await call(
        'desktopIm/releaseCloudFeishuOwnership',
        releaseRequestId === undefined ? { appId } : { appId, releaseRequestId },
      ),
    ),
    beginGroupBinding: async input => cloudGroupBindingBeginResultSchema.parse(
      await call('desktopIm/beginResidentGroupBinding', { input }),
    ),
    getGroupBindingStatus: async challengeId => cloudGroupChallengeClientSchema.parse(
      await call('desktopIm/getResidentGroupBindingStatus', { challengeId }),
    ),
    confirmGroupBinding: async input => cloudGroupBindingConfirmResultSchema.parse(
      await call('desktopIm/confirmResidentGroupBinding', { input }),
    ),
    cancelGroupBinding: async challengeId => cloudGroupChallengeClientSchema.parse(
      await call('desktopIm/cancelResidentGroupBinding', { challengeId }),
    ),
    nativeFeishuOwnership: {
      claim: async appId => residentAdminStatusSchema.parse(await call('desktopIm/prepareLocalFeishuForCloudClaim', { appId })),
      recordRelease: async (appId, releaseProof) => residentAdminStatusSchema.parse(
        await call('desktopIm/recordCloudFeishuReleaseVerified', { appId, releaseProof }),
      ),
    },
    broker,
    org: {
      getOrgStatus,
      probeMemberEndpoint: async input => z.boolean().parse(await call('desktopIm/probeCloudMemberEndpoint', { input })),
      inspectInvite: async input => cloudInviteInspectResultSchema.parse(
        await call('desktopIm/inspectCloudInvite', { input }),
      ),
      claimInvite: async input => cloudInviteClaimResultSchema.parse(
        await call('desktopIm/claimCloudInvite', { input }),
      ),
      completeInvite: async (enrollmentId) => {
        const summary = cloudOrgConnectionSummarySchema.parse(
          await call('desktopIm/completeCloudInvite', enrollmentId === undefined ? {} : { enrollmentId }),
        )
        notifyCloudEnrollmentChanged()
        return summary
      },
      beginFirstAdmin: async input => cloudFirstAdminBeginResultSchema.parse(
        await call('desktopIm/beginFirstAdminCloudEnrollment', { input }),
      ),
      saveFirstAdminDevice: async (input) => {
        const summary = cloudOrgConnectionSummarySchema.parse(
          await call('desktopIm/saveEnrolledFirstAdminDevice', { input }),
        )
        notifyCloudEnrollmentChanged()
        return summary
      },
      beginAdminChallenge: async () => cloudAdminChallengeBeginResultSchema.parse(
        await call('desktopIm/beginCloudAdminSessionChallenge', {}),
      ),
      revokeOwnDevice: async (reason) => {
        const summary = cloudOrgConnectionSummarySchema.parse(
          await call('desktopIm/revokeOwnCloudDevice', reason === undefined ? {} : { reason }),
        )
        notifyCloudEnrollmentChanged()
        return summary
      },
      disconnectOrg: async () => {
        const summary = cloudOrgConnectionSummarySchema.parse(
          await call('desktopIm/disconnectCloudOrg', {}),
        )
        notifyCloudEnrollmentChanged()
        return summary
      },
      clearDraft: async () => cloudOrgConnectionSummarySchema.parse(
        await call('desktopIm/clearCloudPublishDraft', {}),
      ),
    },
    review: {
      pickDirectory,
      getCapabilityStatus,
      getPhaseCReadiness,
      getPhaseDReadiness,
      listWorkspaceFiles: async workspaceDir => workspaceReleaseFileListResultSchema.parse(
        await call('desktopIm/listWorkspaceReleaseFiles', { workspaceDir }),
      ),
      preflight: async input => cloudPreflightResultSchema.parse(
        await call('desktopIm/preflightCloudRelease', { input }),
      ),
      validateOnServer: async input => z.object({
        desktopPreflight: cloudValidationReportClientSchema,
        linuxValidation: cloudValidationReportClientSchema,
      }).parse(await call('desktopIm/validateCloudReleaseOnServer', { input })),
      submitPublicationRequest: async input => cloudPublicationRequestSubmitResultSchema.parse(
        await call('desktopIm/submitCloudPublicationRequest', { input }),
      ),
    },
    inbox: {
      listRequests: async filter => cloudPublicationInboxResultSchema.parse(
        await call('desktopIm/listCloudPublicationRequests', filter === undefined ? {} : { filter }),
      ),
      getRequest: async requestId => cloudPublicationRequestClientSchema.parse(
        await call('desktopIm/getCloudPublicationRequest', { requestId }),
      ),
    },
    tasks: {
      pickDirectory,
      listTasks: async filter => z.array(cloudAuthorizedTaskClientSchema).parse(
        await call('desktopIm/listCloudTasks', filter === undefined ? {} : { filter }),
      ),
      getTask: async taskId => cloudAuthorizedTaskClientSchema.parse(
        await call('desktopIm/getCloudTask', { taskId }),
      ),
      listArtifacts: async filter => z.array(cloudArtifactVersionClientSchema).parse(
        await call('desktopIm/listCloudArtifacts', filter === undefined ? {} : { filter }),
      ),
      importArtifact: async input => cloudArtifactImportResultSchema.parse(
        await call('desktopIm/importCloudArtifact', { input }),
      ),
      listContinuations: async filter => z.array(cloudContinuationRecordClientSchema).parse(
        await call('desktopIm/listCloudContinuations', filter === undefined ? {} : { filter }),
      ),
      startLocalContinuation: async (continuationId) => {
        const verified = cloudContinuationRecordClientSchema.parse(
          await call('desktopIm/verifyCloudContinuation', { continuationId }),
        )
        const workspaceDir = parentDirectoryOf(verified.importedPath)
        if (!workspaceDir) {
          throw new Error(t('cloudTasksContinuationStartFailed'))
        }
        const workspaceRes = z.object({
          workspace: z.looseObject({ workspaceId: z.string().min(1) }),
        }).parse(
          await call('workspace/create', { request: { path: workspaceDir } }),
        )
        const workspaceId = workspaceRes.workspace.workspaceId
        let sessionId: string | undefined
        if (verified.localSessionId && verified.localSessionAvailable !== false) {
          try {
            const adopted = z.looseObject({ sessionId: z.string().min(1) }).parse(
              await call('session/create', {
                request: { workspaceId, sessionId: verified.localSessionId },
              }),
            )
            sessionId = adopted.sessionId
          } catch (_adoptError: unknown) {
            // Fall back to creating a fresh local continuation Session when the previous Session was deleted.
            sessionId = undefined
          }
        }
        const createdFresh = sessionId === undefined
        if (sessionId === undefined) {
          const created = z.looseObject({ sessionId: z.string().min(1) }).parse(
            await call('session/create', { request: { workspaceId } }),
          )
          sessionId = created.sessionId
        }
        const localSessionTitle = verified.localSessionTitle ?? buildLocalContinuationTitle(verified)
        if (createdFresh) {
          await tryRenameContinuationSession(call, sessionId, localSessionTitle)
        }
        const linked = cloudContinuationRecordClientSchema.parse(
          await call('desktopIm/linkCloudContinuationSession', {
            input: {
              continuationId: verified.continuationId,
              localWorkspaceId: workspaceId,
              localSessionId: sessionId,
              localSessionTitle,
            },
          }),
        )
        const targetSessionId = SessionId(sessionId)
        ctx.uiWorkspace.openSession(targetSessionId)
        if (createdFresh) {
          trySeedContinuationDraft(ctx, targetSessionId, linked)
        }
        return linked
      },
      requestProjectPublication: async input => z.object({
        record: cloudProjectPublicationRecordClientSchema,
        idempotentReplay: z.boolean(),
      }).strict().parse(
        await call('desktopIm/requestCloudProjectPublication', { input }),
      ),
      listClarifications: async filter => z.array(cloudClarificationClientSchema).parse(
        await call('desktopIm/listCloudClarifications', filter === undefined ? {} : { filter }),
      ),
      answerClarification: async input => cloudClarificationAnswerResultClientSchema.parse(
        await call('desktopIm/answerCloudClarification', { input }),
      ),
    },
    schedules: {
      listSchedules: async filter => z.array(cloudScheduleClientSchema).parse(
        await call('desktopIm/listCloudSchedules', filter === undefined ? {} : { filter }),
      ),
      listOccurrences: async filter => z.array(cloudScheduleOccurrenceClientSchema).parse(
        await call('desktopIm/listCloudScheduleOccurrences', filter === undefined ? {} : { filter }),
      ),
    },
    projectPublications: {
      listPublications: async filter => z.array(cloudProjectPublicationRecordClientSchema).parse(
        await call('desktopIm/listCloudProjectPublications', filter === undefined ? {} : { filter }),
      ),
      getPublication: async publicationId => cloudProjectPublicationRecordClientSchema.parse(
        await call('desktopIm/getCloudProjectPublication', { publicationId }),
      ),
      dispatchPublication: async publicationId => z.object({
        record: cloudProjectPublicationRecordClientSchema,
      }).strict().parse(
        await call('desktopIm/dispatchCloudProjectPublication', { publicationId }),
      ),
      prepareBroker: async input => cloudProjectPublicationBrokerContextSchema.parse(
        await call('desktopIm/prepareCloudProjectPublicationBroker', { input }),
      ),
    },
    connectors: {
      getPhaseDReadiness: async () => getPhaseDReadiness(),
      listResources: async filter => z.array(cloudConnectorResourceClientSchema).parse(
        await call('desktopIm/listCloudConnectorResources', filter === undefined ? {} : { filter }),
      ),
      previewResource: async resourceId => cloudConnectorPreviewClientSchema.parse(
        await call('desktopIm/previewCloudConnectorResource', { resourceId }),
      ),
      prepareWrite: async input => cloudConnectorWriteClientSchema.parse(
        await call('desktopIm/prepareCloudConnectorWrite', { input }),
      ),
      listWrites: async filter => z.array(cloudConnectorWriteClientSchema).parse(
        await call('desktopIm/listCloudConnectorWrites', filter === undefined ? {} : { filter }),
      ),
      prepareWriteBroker: async input => cloudConnectorWriteBrokerContextSchema.parse(
        await call('desktopIm/prepareCloudConnectorWriteBroker', { input }),
      ),
      executeWrite: async input => z.object({
        write: cloudConnectorWriteClientSchema,
        idempotentReplay: z.boolean(),
      }).strict().parse(
        await call('desktopIm/executeCloudConnectorWrite', { input }),
      ),
    },
  } satisfies ResidentCloudActions
  const actions: ImSettingsActions = {
    pickDirectory,
    list: async signal => z.array(snapshotSchema).parse(await call('desktopIm/list', {}, signal)),
    providers: async signal => z.array(z.object({ id: z.string() })).parse(await call('llm/listProviders', {}, signal)).map(row => row.id),
    models: async (provider, signal) => {
      const catalog = z.object({ groups: z.array(z.object({ id: z.string(), models: z.array(z.object({ id: z.string() })) })) })
        .parse(await call('session/modelCatalog', {}, signal))
      return catalog.groups.find(group => group.id === provider)?.models.map(model => model.id) ?? []
    },
    save: async (channel, config, secret) => operate('save', { channel, config, secret }, 'saved'),
    test: async channel => operate('test', { channel }, 'tested'),
    setEnabled: async (channel, enabled) => operate('setEnabled', { channel, enabled }, enabled ? 'enabled' : 'disabled'),
    beginPairing: async (channel, input) => operate('beginPairing', { channel, input }, 'pairingStarted'),
    cancelPairing: async (channel, attemptId) => operate(
      'cancelPairing',
      attemptId === undefined ? { channel } : { channel, attemptId },
      'pairingDoneCancelled',
    ),
    confirmPairing: async (channel, input) => operate('confirmPairing', { channel, input }, 'pairingConfirmed'),
    feishuQr: {
      begin: async input => operate('beginFeishuQr', { input }, 'feishuQrStartedToast'),
      cancel: async attemptId => operate(
        'cancelFeishuQr',
        attemptId === undefined ? {} : { attemptId },
        'feishuQrCancelledToast',
      ),
      retryPending: async input => operate(
        'retryFeishuPendingActivation',
        input === undefined ? {} : { input },
        'feishuQrRetriedToast',
      ),
      discardPending: async () => operate('discardFeishuPending', {}, 'feishuQrDiscardedToast'),
    },
    participantRoomStatus: async signal => z.object({ configured: z.boolean() })
      .parse(await call('desktopIm/getParticipantRoomStatus', {}, signal)),
    cloud: cloudActions,
  }
  const entitySlotInjected: CloudEntitySlotInjected = {
    direct: { shared, candidates: cloudActions.listCandidates, review: cloudActions.review },
    getOrgStatus,
    listRequests: async () => cloudPublicationInboxResultSchema.parse(
      await call('desktopIm/listCloudPublicationRequests', {}),
    ),
    saveDraft: async draft => cloudOrgConnectionSummarySchema.parse(
      await call('desktopIm/saveCloudPublishDraft', { draft }),
    ),
    onDraftSaved: () => { notices.show('cloudSlotDraftSaved') },
  }
  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section', id: 'desktop-im', order: 12, label: () => t('nav'), locale: NS,
    inject: () => ({ actions }),
  }, ImSettings))
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay', id: 'desktop-im-notices', locale: NS, inject: () => ({ notices, picker }),
    children: { 'settings.workspace.directoryFlow': { kind: 'single', scope: 'root' } },
  }, ImShellOverlay))
  ctx.slots.inject('assistants.directory.actions', () => ctx.slots.register({
    name: 'assistants.directory.actions', id: 'desktop-im-shared-employees', locale: NS,
    inject: () => ({ shared, broker, getOrgStatus }),
  }, SharedEmployeeDirectoryEntry))
  ctx.slots.inject('assistants.detail.actions', () => ctx.slots.register({
    name: 'assistants.detail.actions',
    id: 'desktop-im-cloud-publish-employee',
    order: 20,
    locale: NS,
    inject: () => entitySlotInjected,
  }, EmployeeCloudPublishSlot))
  ctx.slots.inject('assistants.team.header.actions', () => ctx.slots.register({
    name: 'assistants.team.header.actions',
    id: 'desktop-im-cloud-publish-team',
    order: 20,
    locale: NS,
    inject: () => entitySlotInjected,
  }, StandingTeamCloudPublishSlot))
}

function parentDirectoryOf(filePath: string): string {
  const normalized = filePath.replace(/[\\/]+$/, '')
  const sepIndex = Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf('\\'))
  if (sepIndex < 0) return ''
  if (sepIndex === 0) return normalized.slice(0, 1)
  return normalized.slice(0, sepIndex)
}

function buildLocalContinuationTitle(record: CloudContinuationRecordClient): string {
  const raw = `${record.title} (${record.versionLabel}) · ${record.taskId}`
  const cleaned = raw.replace(/[\r\n\t]+/g, ' ').trim()
  return cleaned.length > 80 ? `${cleaned.slice(0, 77)}...` : cleaned
}

function buildCloudContinuationPrompt(record: CloudContinuationRecordClient): string {
  const lines = [
    'Local continuation from cloud deliverable (local-only copy; edits stay on this machine):',
    `- File: ${record.importedPath}`,
    `- Cloud task: ${record.taskId} (project ${record.projectCode}, revision ${record.revisionId})`,
    `- Artifact: ${record.title} (${record.artifactId} @ ${record.versionLabel})`,
    `- Verified SHA-256: ${record.sha256}`,
  ]
  if (record.sourceRefs.length > 0) {
    lines.push(`- Cited sources: ${record.sourceRefs.join(', ')}`)
  }
  return lines.join('\n')
}

async function tryRenameContinuationSession(
  call: (method: string, args: object, signal?: AbortSignal) => Promise<unknown>,
  sessionId: string,
  title: string,
): Promise<void> {
  try {
    await call('session/rename', { request: { sessionId, title } })
  } catch (_renameError: unknown) {
    // Session creation succeeded; title formatting failures must not block local continuation handoff.
  }
}

interface ClientSessionsBindingReader {
  binding(id: SessionId): unknown
}

interface ClientConversationDraftInitializer {
  readonly input: {
    requestDraftInitialization(
      binding: unknown,
      options: { readonly prompt?: string; readonly clearPreviousDraft?: boolean },
    ): unknown
  }
}

function isClientSessionsBindingReader(value: unknown): value is ClientSessionsBindingReader {
  return typeof value === 'object' && value !== null && 'binding' in value && typeof value.binding === 'function'
}

function isClientConversationDraftInitializer(value: unknown): value is ClientConversationDraftInitializer {
  if (typeof value !== 'object' || value === null || !('input' in value)) return false
  const input = value.input
  return typeof input === 'object' && input !== null
    && 'requestDraftInitialization' in input
    && typeof input.requestDraftInitialization === 'function'
}

function trySeedContinuationDraft(
  ctx: Context,
  sessionId: SessionId,
  record: CloudContinuationRecordClient,
): void {
  const sessionsSvc: unknown = ctx.get('sessions')
  const convSvc: unknown = ctx.get('conversation')
  if (!isClientSessionsBindingReader(sessionsSvc) || !isClientConversationDraftInitializer(convSvc)) return
  const binding = sessionsSvc.binding(sessionId)
  if (binding === undefined) return
  try {
    convSvc.input.requestDraftInitialization(binding, {
      prompt: buildCloudContinuationPrompt(record),
      clearPreviousDraft: false,
    })
  } catch (_draftError: unknown) {
    // Draft prefill is additive; the durable continuation record and opened Session remain usable.
  }
}
