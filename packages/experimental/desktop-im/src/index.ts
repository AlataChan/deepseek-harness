/** Fork-owned desktop IM settings and single-user connection supervisor. */
import type {
  MemberEndpoint,
  ReadSharedEmployeeChat,
  SendSharedEmployeeMessage,
  SharedEmployeeCatalog,
  SharedEmployeeChat,
  SharedEmployeeChats,
  SharedEmployeePublishResult,
} from './types.ts'
import { chmod, mkdir, realpath, stat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { isAbsolute, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { TypertRemoteService, Remote, RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { credentialRef, parseCredentialKey } from '@deepseek-ai/dsh-credentials'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import type {} from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-persistence'
import {
  createDesktopImPairingTransport,
  createDesktopImProbe,
  createDesktopImRuntime,
  DesktopImLease,
  CardConsumers,
  type CardChannel,
  type CardChannelService,
  type CardConsumer,
  type DesktopImTransportDependencies,
  type HttpFetchFn,
} from '@deepseek-ai/dsh-experimental-im-feishu/desktop'
import { isParticipantRoomPort } from './participant-room-port.ts'
import {
  ParticipantRoomStore,
  type DesktopParticipantRoomRead,
  type ParticipantRoomDeploymentConfig,
  type ParticipantRoomEndpointInput,
  type ParticipantRoomStatus,
} from './participant-room-store.ts'
import {
  CloudPublishStore,
  isDesktopAssistantRegistry,
} from './cloud-publish-store.ts'
import { createCloudProjectHubBridge } from './cloud-project-bridge.ts'
import type {} from '@deepseek-ai/dsh-experimental-project-workspace'
import type {
  CloudActivateInput,
  CloudActivateResult,
  CloudAdminChallengeBeginResult,
  CloudArtifactImportInput,
  CloudArtifactImportResult,
  CloudArtifactVersionClient,
  CloudAuthorizedTaskClient,
  CloudCapabilityStatusClient,
  CloudClarificationAnswerResultClient,
  CloudClarificationClient,
  CloudContinuationLinkInput,
  CloudContinuationRecordClient,
  CloudDingTalkOrgStatusClient,
  CloudFirstAdminBeginInput,
  CloudFirstAdminBeginResult,
  CloudGroupBindingBeginInput,
  CloudGroupBindingBeginResult,
  CloudGroupBindingConfirmInput,
  CloudGroupBindingConfirmResult,
  CloudGroupChallengeClient,
  CloudInspectResult,
  CloudInviteClaimInput,
  CloudInviteClaimResult,
  CloudInviteInspectInput,
  CloudInviteInspectResult,
  CloudOrgConnectionSummary,
  CloudPhaseCReadinessClient,
  CloudPhaseDReadinessClient,
  CloudConnectorPreviewClient,
  CloudConnectorResourceClient,
  CloudConnectorWriteBrokerContext,
  CloudConnectorWriteBrokerPrepareInput,
  CloudConnectorWriteClient,
  CloudConnectorWritePrepareInput,
  CloudPreflightInput,
  CloudPreflightResult,
  CloudProbeResult,
  CloudProjectPublicationBrokerContext,
  CloudProjectPublicationBrokerPrepareInput,
  CloudProjectPublicationRecordClient,
  CloudProjectPublicationRequestInput,
  CloudProjectPublicationStateClient,
  CloudPublicationInboxResult,
  CloudPublicationRequestClient,
  CloudPublicationRequestSubmitInput,
  CloudPublicationRequestSubmitResult,
  CloudPublishDraft,
  CloudReleaseOwnershipResult,
  CloudRollbackInput,
  CloudSaveFirstAdminDeviceInput,
  CloudScheduleClient,
  CloudScheduleOccurrenceClient,
  CloudServerValidationResult,
  CloudStageInput,
  CloudStageResult,
  PublishCandidate,
  ResidentAdminEndpointInput,
  ResidentAdminEnrollInput,
  ResidentAdminStatus,
  WorkspaceReleaseFileListResult,
} from './cloud-publish-schema.ts'
import { ImConnectionController } from './controller.ts'
import {
  buildFeishuQrAddons,
  createDefaultFeishuQrProbe,
  FeishuQrConflictError,
  invokeDefaultFeishuRegisterApp,
  readFeishuPending,
  redactFeishuQrDiagnostic,
  type FeishuQrProbeFn,
  type FeishuRegisterAppFn,
} from './feishu-qr.ts'
import {
  beginFeishuQrInputSchema,
  channelSchema,
  retryFeishuPendingInputSchema,
  type BeginFeishuQrInput,
  type BeginPairingInput,
  type ConfirmPairingInput,
  type ConnectionConfig,
  type ImChannel,
  type ImSnapshot,
  type RetryFeishuPendingInput,
} from './schema.ts'

export type {
  BeginFeishuQrInput,
  BeginPairingInput,
  ConfirmPairingInput,
  ConnectionConfig,
  FeishuDomain,
  FeishuQrState,
  ImChannel,
  ImPairingIdentity,
  ImPairingState,
  ImSnapshot,
  RetryFeishuPendingInput,
} from './schema.ts'
export type {
  FeishuQrProbeFn,
  FeishuRegisterAppFn,
  FeishuRegisterAppOptions,
  FeishuRegisterAppResult,
} from './feishu-qr.ts'
export type {
  DesktopParticipantRoomRead,
  ParticipantRoomDeploymentConfig,
  ParticipantRoomEndpointInput,
  ParticipantRoomStatus,
} from './participant-room-store.ts'
export type {
  CloudActivateInput,
  CloudActivateResult,
  CloudAdminChallengeBeginResult,
  CloudArtifactImportInput,
  CloudArtifactImportResult,
  CloudArtifactVersionClient,
  CloudAuthorizedTaskClient,
  CloudCapabilityStatusClient,
  CloudContinuationLinkInput,
  CloudContinuationRecordClient,
  CloudContinuationReferenceClient,
  CloudFirstAdminBeginInput,
  CloudFirstAdminBeginResult,
  CloudGroupBindingBeginInput,
  CloudGroupBindingBeginResult,
  CloudGroupBindingConfirmInput,
  CloudGroupBindingConfirmResult,
  CloudInspectResult,
  CloudInviteClaimInput,
  CloudInviteClaimResult,
  CloudInviteInspectInput,
  CloudInviteInspectResult,
  CloudOrgConnectionSummary,
  CloudPreflightInput,
  CloudPreflightResult,
  CloudProjectPublicationActionProofClient,
  CloudProjectPublicationBrokerContext,
  CloudProjectPublicationBrokerPrepareInput,
  CloudProjectPublicationRecordClient,
  CloudProjectPublicationRequestInput,
  CloudProjectPublicationStateClient,
  CloudPublicationInboxResult,
  CloudPublicationRequestClient,
  CloudPublicationRequestSubmitInput,
  CloudPublicationRequestSubmitResult,
  CloudPublishDraft,
  CloudReleaseOwnershipResult,
  CloudReviewedFileEvidence,
  CloudRollbackInput,
  CloudSaveFirstAdminDeviceInput,
  CloudStageInput,
  CloudStageResult,
  PublishCandidate,
  ResidentAdminEndpointInput,
  ResidentAdminEnrollInput,
  ResidentAdminStatus,
  WorkspaceReleaseFileListResult,
} from './cloud-publish-schema.ts'

/** Narrow Host integrations replaceable by owner-local tests without opening real platform sockets. */
export interface DesktopImInternals {
  /** Optional platform transport factories for keyless local runtime, probe, and pairing tests. */
  readonly transportDependencies?: DesktopImTransportDependencies
  /** Optional wall-clock source for deterministic pairing expiry tests. */
  readonly now?: () => number
  /** Optional replacement for `@larksuiteoapi/node-sdk`'s `registerApp` in keyless QR tests. */
  readonly registerFeishuApp?: FeishuRegisterAppFn
  /** Optional replacement for Feishu HTTP probe and welcome DM calls in keyless QR tests. */
  readonly probeFeishuQr?: FeishuQrProbeFn
  /** Optional injected HTTP fetch used by default Feishu QR probe calls. */
  readonly feishuHttpFetch?: HttpFetchFn
}

/** Resolve the dedicated IM credential reference.
 * @param channel - Platform whose app secret is stored.
 * @returns Reference independent of model-provider keys.
 */
export function imSecretRef(channel: ImChannel): ReturnType<typeof credentialRef> {
  return credentialRef(`OCTOPUS_IM_${channel.toUpperCase()}_APP_SECRET`)
}

/** Resolve the dedicated credential reference for the desktop participant-room bearer secret.
 * @returns Credential reference independent of IM app secrets and model-provider keys.
 */
export function participantRoomTokenRef(): ReturnType<typeof credentialRef> {
  return credentialRef('OCTOPUS_IM_PARTICIPANT_ROOM_TOKEN')
}

/** Resolve the dedicated credential reference for the Linux resident administrator bearer token.
 * @returns Credential reference strictly isolated from participant-room tokens, IM app secrets, and model keys.
 */
export function residentAdminTokenRef(): ReturnType<typeof credentialRef> {
  return credentialRef('OCTOPUS_IM_RESIDENT_ADMIN_TOKEN')
}

/** Resolve the dedicated credential reference for the enrolled organization member device bearer token.
 * Never holds an SSH-verified administrator session token (which lives strictly in the native desktop broker RAM).
 * @returns Credential reference for member device authentication.
 */
export function cloudOrgDeviceTokenRef(): ReturnType<typeof credentialRef> {
  return credentialRef('OCTOPUS_IM_CLOUD_ORG_DEVICE_TOKEN')
}

/** Resolve the dedicated credential reference for the enrolled member device Ed25519 private key PEM.
 * @returns Credential reference for per-device Ed25519 signing.
 */
export function cloudOrgDevicePrivateKeyRef(): ReturnType<typeof credentialRef> {
  return credentialRef('OCTOPUS_IM_CLOUD_ORG_DEVICE_PRIVATE_KEY')
}

/** Resolve the temporary credential reference holding a pending enrollment's Ed25519 private key PEM.
 * @returns Credential reference cleared immediately upon enrollment completion or reset.
 */
export function cloudOrgPendingEnrollmentKeyRef(): ReturnType<typeof credentialRef> {
  return credentialRef('OCTOPUS_IM_CLOUD_ORG_PENDING_ENROLLMENT_KEY')
}

declare module '@deepseek-ai/cordis' {
  interface Context { desktopIm: DesktopIm }
}

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /** Another desktop companion process still holds the IM settings ownership lock. */
    'desktopIm/ownership-busy': Record<string, never>
    /** Local IM settings directory or persisted state failed to initialize. */
    'desktopIm/bootstrap-failed': Record<string, never>
    /** Selected workspace directory is readable or writable by non-owner local users (not POSIX 0700). */
    'desktopIm/workspace-permissions-insecure': { readonly cwd: string; readonly modeOctal: string }
    /** No model provider is configured, so Feishu/Lark QR onboarding cannot select an execution model. */
    'desktopIm/provider-unconfigured': Record<string, never>
    /** A staged Feishu/Lark app awaits activation; retry or discard it before creating another app. */
    'desktopIm/feishu-qr-pending-exists': Record<string, never>
    /** A guided pairing listener or another Feishu/Lark QR scan is already active. */
    'desktopIm/feishu-qr-pairing-active': Record<string, never>
    /** Feishu/Lark app registration failed before a QR code could be shown. */
    'desktopIm/feishu-qr-network': Record<string, never>
    /** Desktop IM service has already begun disposal. */
    'desktopIm/closed': Record<string, never>
    /** Resident Linux admin endpoint is not yet configured. */
    'desktopIm/cloud-not-configured': Record<string, never>
    /** Desktop administrator credential is not yet enrolled. */
    'desktopIm/cloud-not-enrolled': Record<string, never>
    'desktopIm/cloud-shared-unavailable': Record<string, never>
    /** Linux resident administration service rejected a request or failed TLS pinning/protocol negotiation. */
    'desktopIm/cloud-admin-rejected': { readonly code: string; readonly statusCode: number }
    /** Invalid local preflight or publishing input. */
    'desktopIm/cloud-invalid-input': Record<string, never>
    /** Reviewed preview file digests did not match the derived release payload before upload. */
    'desktopIm/cloud-reviewed-files-mismatch': Record<string, never>
    /** Selected locally authored employee or standing team is missing or archived. */
    'desktopIm/cloud-candidate-not-found': Record<string, never>
    /** Assistant registry service is unavailable in this composition. */
    'desktopIm/cloud-assistants-unavailable': Record<string, never>
    /** Local Feishu listener still owns the target App ID; transfer ownership before binding cloud admission. */
    'desktopIm/cloud-ownership-active': Record<string, never>
    /** Requested durable local continuation record does not exist in Desktop state. */
    'desktopIm/cloud-continuation-missing': Record<string, never>
    /** Imported local continuation file is missing, symlinked, or failed digest verification. */
    'desktopIm/cloud-continuation-corrupt': Record<string, never>
    /** Linked local continuation Session does not exist on this Desktop host. */
    'desktopIm/cloud-continuation-session-missing': Record<string, never>
  }
}

/** Deployment limits for the desktop-owned message queues and connection teardown. */
export interface Config {
  /** Absolute settings directory override; empty selects the desktop profile home. */
  settingsDirectory: string
  /** Interval between durable delivery dispatch passes in milliseconds. */
  dispatchIntervalMs: number
  /** Maximum wait for owned Agent shutdown in milliseconds. */
  shutdownTimeoutMs: number
  /** Lifetime of an in-memory local guided pairing challenge in milliseconds. */
  pairingTimeoutMs: number
  /** Maximum Session events read when reconciling a delivery. */
  maxReconciliationEvents: number
  /** Retained work and message admission limits. */
  ingress: {
    /** Maximum retained inbox records before new deliveries are refused. */
    maxStoredDeliveries: number
    /** Maximum simultaneous inbound admission operations. */
    maxPendingAdmissions: number
    /** Maximum UTF-8 prompt size accepted per delivery. */
    maxPromptBytes: number
    /** Maximum UTF-8 final reply size sent to a platform. */
    maxReplyBytes: number
    /** Oldest platform event admitted, in milliseconds. */
    maxEventAgeMs: number
    /** Maximum accepted future timestamp skew in milliseconds. */
    maxFutureSkewMs: number
    /** Maximum confirmed-safe reply attempts. */
    maxOutboxAttempts: number
  }
  /** Optional authenticated TLS 1.3 endpoint for the read-only participant room on a Linux runtime. */
  participantRoom: ParticipantRoomDeploymentConfig
}

// Strongly root ownership leases whose teardown did not complete so GC cannot
// finalize DatabaseSync and release ownership.sqlite while a transport survives.
const retainedUnconfirmedLeases = new Set<DesktopImLease>()

/** Remote service with two independently owned channel controllers. */
export default class DesktopIm extends TypertRemoteService {
  static inject = ['credentials', 'agents', 'sessions', 'sessionPersistence', 'storage', 'llm']
  static Config = Schema.object({
    settingsDirectory: Schema.string().default(''),
    dispatchIntervalMs: Schema.number().min(10).default(1000),
    shutdownTimeoutMs: Schema.number().min(1).max(2147483647).default(15000),
    pairingTimeoutMs: Schema.natural().min(100).max(900000).default(300000),
    maxReconciliationEvents: Schema.natural().min(1).default(1000),
    ingress: Schema.object({
      maxStoredDeliveries: Schema.natural().min(1).default(10000),
      maxPendingAdmissions: Schema.natural().min(1).default(64),
      maxPromptBytes: Schema.natural().min(1).default(32768),
      maxReplyBytes: Schema.natural().min(1).default(32768),
      maxEventAgeMs: Schema.natural().min(1).default(300000),
      maxFutureSkewMs: Schema.natural().default(30000),
      maxOutboxAttempts: Schema.natural().min(1).default(3),
    }),
    participantRoom: Schema.object({
      endpointUrl: Schema.string().default(''),
      caCertPath: Schema.string().default(''),
      serverCertSha256: Schema.string().default(''),
      clientCertPath: Schema.string().default(''),
      clientKeyPath: Schema.string().default(''),
      timeoutMs: Schema.natural().min(1).max(60000).default(10000),
    }),
  })
  private readonly cardConsumers = new CardConsumers()
  private readonly controllers = new Map<ImChannel, ImConnectionController>()
  private readonly directory: string
  private readonly roomStore: ParticipantRoomStore
  private readonly cloudPublishStore: CloudPublishStore
  private readonly registerFeishuApp: FeishuRegisterAppFn
  private readonly activeQrBackgroundPolls = new Set<Promise<void>>()
  private lease: DesktopImLease | undefined
  private bootstrapped = false
  private bootstrapping: Promise<void> | undefined
  private closed = false

  /**
   * @param ctx - Desktop Host services; no platform calls before an explicit saved enable or guided pairing.
   * @param deployment - Deployment timing, ingress, and participant-room limits.
   * @param internals - Optional owner-local test dependencies; omitted in production.
   */
  constructor(ctx: Context, deployment: Config, internals: DesktopImInternals = {}) {
    super(ctx, 'desktopIm')
    const sharedCardChannel: CardChannelService = {
      cardChannel: () => this.cardChannel(),
      registerCardConsumer: (kind, consumer) => this.registerCardConsumer(kind, consumer),
    }
    ctx.provide('cardChannel', sharedCardChannel)
    const directory = deployment.settingsDirectory || dshHomePath('profiles', 'desktop', 'im')
    if (!isAbsolute(directory)) throw new Error('Desktop IM settings directory must be absolute')
    this.directory = directory
    const roomStore = new ParticipantRoomStore(directory, deployment.participantRoom, {
      getToken: async () => (await ctx.credentials.resolve(participantRoomTokenRef()))?.value,
      setToken: async (token) => { await ctx.credentials.set(participantRoomTokenRef(), token) },
      inProcessPort: () => {
        const port = this.ctx.get('imParticipantRoom')
        return isParticipantRoomPort(port) ? port : undefined
      },
    })
    this.roomStore = roomStore
    const cloudPublishStore = new CloudPublishStore(directory, {
      getAdminToken: async () => (await ctx.credentials.resolve(residentAdminTokenRef()))?.value,
      setAdminToken: async (token) => { await ctx.credentials.set(residentAdminTokenRef(), token) },
      clearAdminToken: async () => { await ctx.credentials.unset(residentAdminTokenRef()) },
      getOrgDeviceToken: async () => (await ctx.credentials.resolve(cloudOrgDeviceTokenRef()))?.value,
      setOrgDeviceToken: async (token) => { await ctx.credentials.set(cloudOrgDeviceTokenRef(), token) },
      clearOrgDeviceToken: async () => { await ctx.credentials.unset(cloudOrgDeviceTokenRef()) },
      getOrgDevicePrivateKey: async () => (await ctx.credentials.resolve(cloudOrgDevicePrivateKeyRef()))?.value,
      setOrgDevicePrivateKey: async (pem) => { await ctx.credentials.set(cloudOrgDevicePrivateKeyRef(), pem) },
      clearOrgDevicePrivateKey: async () => { await ctx.credentials.unset(cloudOrgDevicePrivateKeyRef()) },
      getPendingEnrollmentPrivateKey: async () => (await ctx.credentials.resolve(cloudOrgPendingEnrollmentKeyRef()))?.value,
      setPendingEnrollmentPrivateKey: async (pem) => { await ctx.credentials.set(cloudOrgPendingEnrollmentKeyRef(), pem) },
      clearPendingEnrollmentPrivateKey: async () => { await ctx.credentials.unset(cloudOrgPendingEnrollmentKeyRef()) },
      getAssistants: () => {
        const value: unknown = this.ctx.get('assistants')
        return isDesktopAssistantRegistry(value) ? value : undefined
      },
      listLocalProviders: () => ctx.llm.listProviders().map(provider => provider.id),
      getLocalFeishuSnapshot: () => this.controller('feishu').snapshot(),
      disableLocalFeishu: () => this.controller('feishu').setEnabled(false),
      cancelLocalFeishuPairing: () => this.controller('feishu').cancelPairing(),
      verifyLocalSessionExists: async (rawSessionId) => {
        const sid = SessionId(rawSessionId)
        if (ctx.sessions.get(sid) !== undefined) return true
        const snapshot = await ctx.sessionPersistence.stat(sid)
        return snapshot !== undefined
      },
      inspectLocalDisclosureEvidence: async (request) => {
        const pw = this.ctx.get('projectWorkspaces')
        if (pw === undefined) {
          return { workspacePersonalCredentialTainted: false, modifiedContinuationFiles: [] }
        }
        return pw.inspectLocalDisclosureEvidence(request)
      },
    })
    this.cloudPublishStore = cloudPublishStore
    this.registerFeishuApp = internals.registerFeishuApp ?? invokeDefaultFeishuRegisterApp
    const probeFeishuQr = internals.probeFeishuQr ?? createDefaultFeishuQrProbe(
      internals.feishuHttpFetch ?? internals.transportDependencies?.feishu?.fetchFn,
    )
    const resolveChannelSecret = async (selected: ImChannel, secretRef: string | null): Promise<string | undefined> => {
      if (secretRef === null) return (await ctx.credentials.resolve(imSecretRef(selected)))?.value
      const record = await ctx.credentials.readRecord(parseCredentialKey(secretRef))
      return record?.kind === 'api-key' && typeof record.key === 'string' && record.key.length > 0
        ? record.key
        : undefined
    }
    const transportDeps = internals.transportDependencies ?? {}
    for (const channel of channelSchema.options) {
      const controller = new ImConnectionController(channel, directory, {
        hasSecret: async (selected, secretRef) => (
          secretRef === null
            ? (await ctx.credentials.describe(imSecretRef(selected))).configured
            : (await resolveChannelSecret(selected, secretRef)) !== undefined
        ),
        getSecret: resolveChannelSecret,
        setSecret: async (selected, secret, secretRef) => {
          if (secretRef === null) {
            await ctx.credentials.set(imSecretRef(selected), secret)
            return
          }
          await ctx.credentials.modifyRecord(
            parseCredentialKey(secretRef),
            () => Promise.resolve({ kind: 'api-key' as const, key: secret }),
          )
        },
        deleteSecret: async (_selected, secretRef) => {
          await ctx.credentials.deleteRecord(parseCredentialKey(secretRef))
        },
        validate: async (config) => {
          if (!isAbsolute(config.cwd)) throw new Error('Select an absolute workspace directory')
          const cwd = await realpath(config.cwd)
          const info = await stat(cwd)
          if (!info.isDirectory() || (process.getuid && info.uid !== process.getuid())) {
            throw new Error('Select a workspace owned by this desktop user')
          }
          if (!ctx.llm.listProviders().some(provider => provider.id === config.provider)) throw new Error('Configure the selected model provider first')
          return { ...config, cwd }
        },
        create: async (selected, config, failure, test, generation, secretRef) => {
          if (this.closed) throw new Error('Desktop IM is closing')
          const secret = await resolveChannelSecret(selected, secretRef)
          if (!secret) throw new Error('IM app secret is missing')
          if (test) return createDesktopImProbe(selected, config.appId, secret, config.tenantId, transportDeps, config.domain)
          const stateKey = config.domain === 'lark'
            ? [config.appId, config.tenantId, config.chatId, config.senderId, config.cwd, 'lark']
            : [config.appId, config.tenantId, config.chatId, config.senderId, config.cwd]
          return createDesktopImRuntime(ctx, { ...config, provider: selected, appSecret: secret,
            ...(selected === 'feishu' && config.domain !== undefined ? { feishuDomain: config.domain } : {}),
            modelSelection: { provider: config.provider, model: config.model },
            stateDirectory: join(directory, selected, createHash('sha256')
              .update(JSON.stringify(stateKey)).digest('hex')),
            dispatchIntervalMs: deployment.dispatchIntervalMs,
            shutdownTimeoutMs: deployment.shutdownTimeoutMs,
            ingress: deployment.ingress, maxReconciliationEvents: deployment.maxReconciliationEvents,
          }, failure, transportDeps, { generation, consumers: this.cardConsumers })
        },
        createPairing: (selected, appId, secret, onMessage, feishuDomain) => {
          if (this.closed) return Promise.reject(new Error('Desktop IM is closing'))
          return Promise.resolve(createDesktopImPairingTransport(selected, appId, secret, onMessage, transportDeps, feishuDomain))
        },
        probeFeishuQr,
      }, {
        pairingTimeoutMs: deployment.pairingTimeoutMs,
        ...(internals.now === undefined ? {} : { now: internals.now }),
      })
      this.controllers.set(channel, controller)
    }
    ctx.inject(['projectWorkspaces'], (injected) => {
      const bridge = createCloudProjectHubBridge(async () => {
        await this.ensureReady()
        return this.cloudPublishStore.getEnrolledProjectClient()
      })
      injected.effect(
        () => injected.projectWorkspaces.registerCloudBridge(bridge),
        'desktop-im: cloud project workspace bridge',
      )
    })
    ctx.effect(() => async () => {
      this.closed = true
      const results = await Promise.allSettled([
        roomStore.close(),
        cloudPublishStore.close(),
        ...[...this.controllers.values()].map(controller => controller.close()),
        ...this.activeQrBackgroundPolls,
      ])
      await this.bootstrapping?.catch(() => undefined)
      const failed = results.find(result => result.status === 'rejected')
      if (failed?.status === 'rejected') {
        if (this.lease !== undefined) {
          retainedUnconfirmedLeases.add(this.lease)
          this.lease = undefined
        }
        throw failed.reason
      }
      this.lease?.release()
      this.lease = undefined
    }, 'desktop-im: owned connections')
    void this.ensureReady().catch(() => {
      // Bootstrap failures are logged in bootstrap() and retried by subsequent remote calls.
    })
  }

  /** Read both channel configurations and live status.
   * @returns Non-secret configuration and connection status for both platforms.
   */
  @Remote
  async list(): Promise<ImSnapshot[]> {
    await this.ensureReady()
    return Promise.all([...this.controllers.values()].map(controller => controller.snapshot()))
  }

  /**
   * Save a connection without enabling it.
   * @param channel - Selected platform.
   * @param config - Non-secret form settings.
   * @param secret - Replacement secret or blank to retain.
   * @returns Saved OFF status.
   */
  @Remote
  async save(channel: ImChannel, config: ConnectionConfig, secret: string): Promise<ImSnapshot> {
    await this.ensureReady()
    if (channel === 'feishu') {
      return this.cloudPublishStore.runWithLocalFeishuStateLock(
        () => this.controller('feishu').save(config, secret),
      )
    }
    return this.controller(channel).save(config, secret)
  }

  /** Apply the operator's enabled choice and await its outcome.
   * @param channel - Selected platform.
   * @param enabled - Explicit ON/OFF choice.
   * @returns Settled lifecycle status.
   */
  @Remote
  async setEnabled(channel: ImChannel, enabled: boolean): Promise<ImSnapshot> {
    await this.ensureReady()
    if (channel === 'feishu') {
      if (enabled) {
        return this.cloudPublishStore.runWithLocalFeishuListenerGuard(
          authorizeAppId => this.controller('feishu').setEnabled(enabled, { authorizeAppId }),
        )
      }
      return this.cloudPublishStore.runWithLocalFeishuStateLock(
        () => this.controller('feishu').setEnabled(enabled),
      )
    }
    return this.controller(channel).setEnabled(enabled)
  }

  /**
   * Authenticate a saved connection without executing tasks.
   * @param channel - Saved platform connection.
   * @returns Probe completion; no message admission or model invocation.
   */
  @Remote
  async test(channel: ImChannel): Promise<ImSnapshot> {
    await this.ensureReady()
    if (channel === 'feishu') {
      return this.cloudPublishStore.runWithLocalFeishuListenerGuard(
        authorizeAppId => this.controller('feishu').test({ authorizeAppId }),
      )
    }
    return this.controller(channel).test()
  }

  /**
   * Start a temporary local guided pairing listener with a short-lived single-use challenge code.
   * Requires the channel to be disabled and preserves existing saved settings until confirmation.
   * @param channel - Target platform.
   * @param input - App ID, secret (blank only for the same saved app), and optional expected private chat ID.
   * @returns Redacted status containing the active listening attempt and copyable challenge code.
   */
  @Remote
  async beginPairing(channel: ImChannel, input: BeginPairingInput): Promise<ImSnapshot> {
    await this.ensureReady()
    if (channel === 'feishu') {
      return this.cloudPublishStore.runWithLocalFeishuListenerGuard(
        authorizeAppId => this.controller('feishu').beginPairing(input, { authorizeAppId }),
      )
    }
    return this.controller(channel).beginPairing(input)
  }

  /**
   * Cancel an active local guided pairing attempt and close its transient transport.
   * @param channel - Target platform.
   * @param attemptId - Optional expected attempt ID; mismatches are rejected.
   * @returns Redacted status with preserved saved settings and cancelled pairing state.
   */
  @Remote
  async cancelPairing(channel: ImChannel, attemptId?: string): Promise<ImSnapshot> {
    await this.ensureReady()
    if (channel === 'feishu') {
      return this.cloudPublishStore.runWithLocalFeishuStateLock(
        () => this.controller('feishu').cancelPairing(attemptId),
      )
    }
    return this.controller(channel).cancelPairing(attemptId)
  }

  /**
   * Explicitly confirm a verified local guided pairing attempt and save the binding in OFF state.
   * Derives app, organization, chat, and sender IDs strictly from server-side matched state.
   * @param channel - Target platform.
   * @param input - Matched attempt ID and local workspace/provider/model execution settings.
   * @returns Saved OFF status ready for explicit operator enablement.
   */
  @Remote
  async confirmPairing(channel: ImChannel, input: ConfirmPairingInput): Promise<ImSnapshot> {
    await this.ensureReady()
    if (channel === 'feishu') {
      return this.cloudPublishStore.runWithLocalFeishuStateLock(
        () => this.controller('feishu').confirmPairing(input),
      )
    }
    return this.controller(channel).confirmPairing(input)
  }

  /**
   * Start one-scan Feishu/Lark QR app registration (or scope repair on a staged pending app).
   * Validates POSIX `0700` workspace privacy BEFORE calling `registerApp`, and runs polling
   * strictly outside both the controller mutation queue and cloud ownership locks.
   * @param input - Local workspace, model selection, optional `0700` repair consent, and optional pending repair flag.
   * @returns Channel snapshot containing the ready QR verification URL while polling continues asynchronously.
   */
  @Remote
  async beginFeishuQr(input?: BeginFeishuQrInput): Promise<ImSnapshot> {
    await this.ensureReady()
    try {
      return await this.startFeishuQr(beginFeishuQrInputSchema.parse(input ?? {}))
    } catch (error) {
      throw this.feishuQrFailure('beginFeishuQr', error)
    }
  }

  /**
   * Cancel an active Feishu/Lark QR scan or fallback first-DM listener without disturbing any active bot.
   * @param attemptId - Optional expected attempt ID.
   * @returns Redacted Feishu channel snapshot.
   */
  @Remote
  async cancelFeishuQr(attemptId?: string): Promise<ImSnapshot> {
    await this.ensureReady()
    return this.controller('feishu').cancelFeishuQr(attemptId)
  }

  /**
   * Retry activating a staged `feishu-pending.json` app without creating another Feishu app.
   * @param input - Optional updated workspace/provider/model or `0700` permission repair confirmation.
   * @returns Redacted Feishu channel snapshot.
   */
  @Remote
  async retryFeishuPendingActivation(input?: RetryFeishuPendingInput): Promise<ImSnapshot> {
    await this.ensureReady()
    try {
      return await this.retryPendingFeishu(retryFeishuPendingInputSchema.parse(input ?? {}))
    } catch (error) {
      throw this.feishuQrFailure('retryFeishuPendingActivation', error)
    }
  }

  private async startFeishuQr(parsed: BeginFeishuQrInput): Promise<ImSnapshot> {
    const resolved = await this.resolveQrExecutionDefaults(parsed)
    const feishu = this.controller('feishu')
    const prepared = await feishu.prepareFeishuQrAttempt({ ...parsed, ...resolved })
    let resolveQrReady!: () => void
    let rejectQrReady!: (error: unknown) => void
    let qrReadySettled = false
    const isQrReadySettled = () => qrReadySettled
    const qrReadyPromise = new Promise<void>((resolve, reject) => {
      resolveQrReady = () => { if (!qrReadySettled) { qrReadySettled = true; resolve() } }
      rejectQrReady = (err) => {
        if (!qrReadySettled) {
          qrReadySettled = true
          reject(err instanceof Error ? err : new Error(
            typeof err === 'object' && err !== null && 'description' in err
              ? String((err as { description?: unknown }).description)
              : String(err),
          ))
        }
      }
    })
    const poll = (async () => {
      try {
        const result = await this.registerFeishuApp({
          signal: prepared.signal,
          appPreset: {
            name: prepared.appName ?? 'Octopus 桌面助手',
            desc: '由 Octopus 桌面端一键创建的专属飞书助手',
          },
          addons: buildFeishuQrAddons(),
          createOnly: prepared.repairAppId === undefined,
          ...(prepared.repairAppId !== undefined ? { appId: prepared.repairAppId } : {}),
          onQRCodeReady: (info) => {
            feishu.updateFeishuQrPrompt(prepared.attemptId, { qrUrl: info.url, expireInSeconds: info.expireIn })
            resolveQrReady()
          },
          onStatusChange: (info) => {
            if (info.status === 'domain_switched') {
              feishu.updateFeishuQrPrompt(prepared.attemptId, { domain: 'lark' })
            }
          },
        })
        resolveQrReady()
        if (this.closed || prepared.signal.aborted) return
        await this.cloudPublishStore.runWithLocalFeishuListenerGuard(authorizeAppId =>
          feishu.commitFeishuQrRegistration(prepared.attemptId, result, {
            authorizeAppId,
            onAwaitingFirstDmCaptured: (capturedAttemptId) => {
              this.scheduleFeishuFirstDmCompletion(capturedAttemptId)
            },
          }),
        )
      } catch (error) {
        if (!isQrReadySettled()) {
          const outcome = classifyQrError(error, prepared.signal.aborted)
          await feishu.settleFeishuQrFailure(prepared.attemptId, outcome).catch(() => undefined)
          if (outcome === 'network') {
            this.ctx.logger.error(`Desktop IM Feishu QR registration failed before QR display: ${redactFeishuQrDiagnostic(error)}`)
            rejectQrReady(new RemoteError(
              'desktopIm/feishu-qr-network',
              'Feishu/Lark app registration could not be reached to generate a QR code',
              {},
            ))
          } else {
            rejectQrReady(error)
          }
          return
        }
        if (!this.closed) {
          if (!prepared.signal.aborted) {
            this.ctx.logger.error(`Desktop IM Feishu QR background registration failed: ${redactFeishuQrDiagnostic(error)}`)
          }
          await feishu.settleFeishuQrFailure(prepared.attemptId, classifyQrError(error, prepared.signal.aborted))
            .catch(() => undefined)
        }
      }
    })()
    this.activeQrBackgroundPolls.add(poll)
    void poll.finally(() => { this.activeQrBackgroundPolls.delete(poll) })
    await qrReadyPromise
    return feishu.snapshot()
  }

  /** Map QR onboarding failures to structured Remote errors and log a secret-free diagnostic. */
  private feishuQrFailure(operation: 'beginFeishuQr' | 'retryFeishuPendingActivation', error: unknown): unknown {
    let mapped: unknown = error
    if (error instanceof FeishuQrConflictError) {
      mapped = new RemoteError(
        error.reason === 'pending-exists' ? 'desktopIm/feishu-qr-pending-exists' : 'desktopIm/feishu-qr-pairing-active',
        error.message,
        {},
      )
    }
    const code = mapped instanceof RemoteError && typeof mapped.code === 'string' ? mapped.code : 'unstructured'
    this.ctx.logger.error(`Desktop IM ${operation} failed (${code}): ${redactFeishuQrDiagnostic(error)}`)
    return mapped
  }

  private async retryPendingFeishu(parsed: RetryFeishuPendingInput): Promise<ImSnapshot> {
    let nextCwd = parsed.cwd
    if (nextCwd !== undefined) {
      nextCwd = await this.preflightQrWorkspace(nextCwd, parsed.fixWorkspacePermissions === true)
    } else {
      const stagedPending = await readFeishuPending(this.directory)
      if (stagedPending !== null) {
        nextCwd = await this.preflightQrWorkspace(stagedPending.cwd, parsed.fixWorkspacePermissions === true)
      }
    }
    const feishu = this.controller('feishu')
    return this.cloudPublishStore.runWithLocalFeishuListenerGuard(authorizeAppId =>
      feishu.retryFeishuPendingActivation(
        { ...parsed, ...(nextCwd !== undefined ? { cwd: nextCwd } : {}) },
        {
          authorizeAppId,
          onAwaitingFirstDmCaptured: (capturedAttemptId) => {
            this.scheduleFeishuFirstDmCompletion(capturedAttemptId)
          },
        },
      ),
    )
  }

  /**
   * Discard a staged `feishu-pending.json` app without deleting any secret shared with active `feishu.json`.
   * @returns Redacted Feishu channel snapshot.
   */
  @Remote
  async discardFeishuPending(): Promise<ImSnapshot> {
    await this.ensureReady()
    return this.cloudPublishStore.runWithLocalFeishuStateLock(
      () => this.controller('feishu').discardFeishuPending(),
    )
  }

  /**
   * Configure the authenticated TLS 1.3 Linux runtime endpoint for the participant room.
   * @param input - HTTPS endpoint URL and optional CA PEM or leaf SHA-256 certificate pin.
   * @returns Updated non-secret room configuration status.
   */
  @Remote
  async configureParticipantRoom(input: ParticipantRoomEndpointInput): Promise<ParticipantRoomStatus> {
    await this.ensureReady()
    return this.roomStore.configure(input)
  }

  /**
   * Read non-secret status of the desktop participant-room endpoint and pairing.
   * @returns Configured endpoint and persisted non-secret identifiers.
   */
  @Remote
  async getParticipantRoomStatus(): Promise<ParticipantRoomStatus> {
    await this.ensureReady()
    return this.roomStore.status()
  }

  /**
   * Mint a desktop room connection. The operator cookie is not a participant identity.
   * @returns The connection id and the private-chat confirmation code.
   */
  @Remote
  async beginParticipantRoom(): Promise<{ readonly connectionId: string; readonly code: string; readonly expiresAt: string }> {
    await this.ensureReady()
    return this.roomStore.begin()
  }

  /**
   * Read the room for the persisted or host-minted connection. A person id is not accepted.
   * @param connectionId - Optional explicit connection id returned by `beginParticipantRoom`.
   * @param taskId - Optional task on that connection.
   * @returns The room read, active pairing challenge, unconfigured notice, or denial with no task body.
   */
  @Remote
  async readParticipantRoom(connectionId?: string, taskId?: string): Promise<DesktopParticipantRoomRead> {
    await this.ensureReady()
    return this.roomStore.read(connectionId, taskId)
  }

  /**
   * Read non-secret status of the Linux resident administration endpoint, enrollment, and local Feishu ownership.
   * @returns Redacted resident administration status.
   */
  @Remote
  async getResidentAdminStatus(): Promise<ResidentAdminStatus> {
    await this.ensureReady()
    return this.cloudPublishStore.getStatus()
  }

  /**
   * Verify a prospective member URL using the administrator's trusted TLS fingerprint.
   * @param input - Reachable organization endpoint and its certificate details.
   * @returns Whether the reachable service belongs to the enrolled tenant.
   */
  @Remote
  async probeCloudMemberEndpoint(input: MemberEndpoint): Promise<boolean> {
    await this.ensureReady()
    return this.cloudPublishStore.probeMemberEndpoint(input)
  }

  /**
   * Configure the pinned TLS 1.3 endpoint for the Linux resident administration service.
   * @param input - Clean `https://` URL and optional CA PEM or leaf SHA-256 certificate pin.
   * @returns Updated non-secret resident administration status.
   */
  @Remote
  async configureResidentAdmin(input: ResidentAdminEndpointInput): Promise<ResidentAdminStatus> {
    await this.ensureReady()
    return this.cloudPublishStore.configureEndpoint(input)
  }

  /**
   * Verify the pinned Linux TLS 1.3 server and negotiate protocol versions and capabilities
   * before sending any bootstrap secret.
   * @returns Negotiated protocol version, live Linux capabilities, and updated status.
   */
  @Remote
  async probeResidentAdmin(): Promise<CloudProbeResult> {
    await this.ensureReady()
    return this.cloudPublishStore.probeServer()
  }

  /**
   * Negotiate protocol and exchange the expiring single-use bootstrap secret for a revocable
   * tenant-scoped admin token kept strictly in Desktop Host credentials.
   * @param input - Single-use bootstrap secret and optional label.
   * @returns Updated non-secret resident administration status.
   */
  @Remote
  async enrollResidentAdmin(input: ResidentAdminEnrollInput): Promise<ResidentAdminStatus> {
    await this.ensureReady()
    return this.cloudPublishStore.enroll(input)
  }

  /**
   * Rotate the active tenant admin credential on Linux and replace the stored desktop credential.
   * @param label - Optional replacement token label.
   * @returns Updated non-secret resident administration status.
   */
  @Remote
  async rotateResidentAdminToken(label?: string): Promise<ResidentAdminStatus> {
    await this.ensureReady()
    return this.cloudPublishStore.rotateToken(label)
  }

  /**
   * List real locally authored employees and standing teams from `ctx.assistants`
   * with roster compatibility and local-only dependency summaries.
   * @returns Publishable and inspectable local candidates.
   */
  @Remote
  async listPublishCandidates(): Promise<readonly PublishCandidate[]> {
    await this.ensureReady()
    return this.cloudPublishStore.listPublishCandidates()
  }

  /**
   * Derive an explicit portable release manifest from a real locally authored employee or standing team
   * and run desktop preflight against the live negotiated Linux inventory (or portable baseline when offline).
   * @param input - Local entity selection, workspace folder, approved relative paths, and optional overrides.
   * @returns Derived manifest, desktop preflight report, applied remediations, and inventory source.
   */
  @Remote
  async preflightCloudRelease(input: CloudPreflightInput): Promise<CloudPreflightResult> {
    await this.ensureReady()
    return this.cloudPublishStore.preflightRelease(input)
  }

  /**
   * Derive the portable release manifest and submit it over TLS 1.3 to Linux for independent validation.
   * @param input - Local entity selection, workspace folder, and approved relative paths.
   * @returns Derived manifest, desktop preflight report, and independent Linux validation report.
   */
  @Remote
  async validateCloudReleaseOnServer(input: CloudPreflightInput): Promise<CloudServerValidationResult> {
    await this.ensureReady()
    return this.cloudPublishStore.validateReleaseOnServer(input)
  }

  /**
   * Stage a derived portable release manifest and its approved files privately on the Linux service.
   * @param input - Local entity selection, workspace folder, approved files, and optional uploadRequestId.
   * @returns Staged Linux revision record, validation report, uploadRequestId, and idempotency flag.
   */
  @Remote
  async stageCloudRelease(input: CloudStageInput): Promise<CloudStageResult> {
    await this.ensureReady()
    return this.cloudPublishStore.stageRelease(input)
  }

  /**
   * Promote a staged verified revision on Linux with compare-and-swap against the previous active revision.
   * @param input - Target revision ID, expected active revision ID, optional request ID, and ingress toggle.
   * @returns Activated revision and active deployment state.
   */
  @Remote
  async activateCloudRelease(input: CloudActivateInput): Promise<CloudActivateResult> {
    await this.ensureReady()
    return this.cloudPublishStore.activateRelease(input)
  }

  /**
   * Roll back future runs on Linux to an earlier verified revision with compare-and-swap.
   * @param input - Target prior revision ID, expected current active revision ID, and optional request ID.
   * @returns Activated rolled-back revision and active deployment state.
   */
  @Remote
  async rollbackCloudRelease(input: CloudRollbackInput): Promise<CloudActivateResult> {
    await this.ensureReady()
    return this.cloudPublishStore.rollbackRelease(input)
  }

  /**
   * Inspect active revision, revision history, bound Feishu routes, active challenges, and redacted audit log.
   * @returns Redacted operational snapshot from the Linux resident service.
   */
  @Remote
  async inspectResidentService(): Promise<CloudInspectResult> {
    await this.ensureReady()
    return this.cloudPublishStore.inspectServer()
  }

  /**
   * Transfer ownership of a locally configured Feishu App ID to the cloud resident service by durably
   * recording intent, cancelling local pairing, disabling and draining the local listener, and verifying stop.
   * @param appId - Feishu App ID to stop locally before cloud binding.
   * @returns Updated resident administration status.
   */
  @Remote
  async transferLocalFeishuOwnership(appId: string): Promise<ResidentAdminStatus> {
    await this.ensureReady()
    return this.cloudPublishStore.transferLocalFeishuOwnership(appId)
  }

  /**
   * Verify no conflicting local Feishu listener is active for `appId` and durably record a local
   * cloud ownership hold before the OS-isolated native broker activates cloud ingress or binds a group.
   * @param appId - Feishu App ID being claimed by cloud.
   * @returns Updated resident administration status.
   */
  @Remote
  async prepareLocalFeishuForCloudClaim(appId: string): Promise<ResidentAdminStatus> {
    await this.ensureReady()
    return this.cloudPublishStore.prepareLocalFeishuForCloudClaim(appId)
  }

  /**
   * Clear a durable local Feishu transfer hold after the OS-isolated native administrator broker
   * receives server-confirmed listener stop from Linux `/v1/admin/feishu/release`.
   * @param appId - Released Feishu App ID.
   * @param releaseProof - Server-confirmed release proof fields.
   * @returns Updated resident administration status.
   */
  @Remote
  async recordCloudFeishuReleaseVerified(
    appId: string,
    releaseProof: { readonly released: true; readonly listenerStopped: true; readonly releasedAt: string },
  ): Promise<ResidentAdminStatus> {
    await this.ensureReady()
    return this.cloudPublishStore.recordCloudFeishuReleaseVerified(appId, releaseProof)
  }

  /**
   * Shut down cloud task admission and obtain server-confirmed Feishu WebSocket listener stop
   * for `appId`, releasing the local Desktop transfer hold only after the server confirms stop.
   * @param appId - Feishu App ID to release from cloud back to local Desktop.
   * @param releaseRequestId - Optional persistent idempotency request ID for retry recovery.
   * @returns Confirmed server listener stop metadata and updated resident administration status.
   */
  @Remote
  async releaseCloudFeishuOwnership(appId: string, releaseRequestId?: string): Promise<CloudReleaseOwnershipResult> {
    await this.ensureReady()
    return this.cloudPublishStore.releaseCloudFeishuOwnership(appId, releaseRequestId)
  }

  /**
   * Start a short-lived single-use guided Feishu group binding challenge on Linux after verifying
   * no local listener actively owns the same App ID.
   * @param input - App ID, project code, target revision ID, authorized Feishu sender, and optional TTL.
   * @returns Challenge metadata and one-time copyable code.
   */
  @Remote
  async beginResidentGroupBinding(input: CloudGroupBindingBeginInput): Promise<CloudGroupBindingBeginResult> {
    await this.ensureReady()
    return this.cloudPublishStore.beginGroupBinding(input)
  }

  /**
   * Read the redacted status of an active guided Feishu group binding challenge.
   * @param challengeId - Challenge UUID.
   * @returns Updated redacted challenge status including captured group chat ID once matched.
   */
  @Remote
  async getResidentGroupBindingStatus(challengeId: string): Promise<CloudGroupChallengeClient> {
    await this.ensureReady()
    return this.cloudPublishStore.getGroupBindingStatus(challengeId)
  }

  /**
   * Confirm a captured guided Feishu group binding challenge, committing the route and enabling admission.
   * @param input - Challenge ID, App ID, bot Open ID, recipient policy, group readability, and named approvers.
   * @returns Committed group route and confirmed challenge.
   */
  @Remote
  async confirmResidentGroupBinding(input: CloudGroupBindingConfirmInput): Promise<CloudGroupBindingConfirmResult> {
    await this.ensureReady()
    return this.cloudPublishStore.confirmGroupBinding(input)
  }

  /**
   * Cancel a pending or captured guided Feishu group binding challenge without activating any route.
   * @param challengeId - Challenge UUID.
   * @returns Cancelled challenge status.
   */
  @Remote
  async cancelResidentGroupBinding(challengeId: string): Promise<CloudGroupChallengeClient> {
    await this.ensureReady()
    return this.cloudPublishStore.cancelGroupBinding(challengeId)
  }

  /**
   * Read the non-secret v2 organization connection summary, enrolled member device metadata,
   * pending enrollment verification code, and saved local publish draft.
   * @returns Non-secret organization connection status.
   */
  @Remote
  async getCloudOrgConnectionStatus(): Promise<CloudOrgConnectionSummary> {
    await this.ensureReady()
    return this.cloudPublishStore.getOrgConnectionStatus()
  }

  /**
   * Inspect a trusted organization invitation over pinned TLS 1.3 BEFORE joining so Desktop displays
   * verified organization name and intended member identity without requiring Feishu.
   * @param input - Invitation code and optional endpoint/pin configuration.
   * @returns Verified organization and intended member identity.
   */
  @Remote
  async inspectCloudInvite(input: CloudInviteInspectInput): Promise<CloudInviteInspectResult> {
    await this.ensureReady()
    return this.cloudPublishStore.inspectCloudInvite(input)
  }

  /**
   * Claim a trusted organization invitation using a fresh Ed25519 device key pair and return the
   * verification code for administrator confirmation.
   * @param input - Invitation code, optional endpoint/pin configuration, and device label.
   * @returns Verification code and updated connection summary.
   */
  @Remote
  async claimCloudInvite(input: CloudInviteClaimInput): Promise<CloudInviteClaimResult> {
    await this.ensureReady()
    return this.cloudPublishStore.claimCloudInvite(input)
  }

  /**
   * Complete a confirmed organization invitation enrollment and store only the member device credential.
   * @param enrollmentId - Optional pending enrollment UUID.
   * @returns Updated connected organization summary.
   */
  @Remote
  async completeCloudInvite(enrollmentId?: string): Promise<CloudOrgConnectionSummary> {
    await this.ensureReady()
    return this.cloudPublishStore.completeCloudInvite(enrollmentId)
  }

  /**
   * Begin first-device administrator enrollment on the companion side (generates Ed25519 key pair
   * and signed device proof; native Rust broker owns SSH verification and `AdminSession` custody).
   * @param input - Member ID, optional endpoint/pin configuration, and device label.
   * @returns Challenge payload handed to the native Rust administrator broker.
   */
  @Remote
  async beginFirstAdminCloudEnrollment(input: CloudFirstAdminBeginInput): Promise<CloudFirstAdminBeginResult> {
    await this.ensureReady()
    return this.cloudPublishStore.beginFirstAdminEnrollment(input)
  }

  /**
   * Persist only the member device credential and non-secret metadata after the native Rust broker
   * completed first-admin enrollment and kept `adminSession.sessionToken` strictly in Rust RAM.
   * @param input - Redacted enrollment output from the native Rust broker.
   * @returns Updated connected organization summary.
   */
  @Remote
  async saveEnrolledFirstAdminDevice(input: CloudSaveFirstAdminDeviceInput): Promise<CloudOrgConnectionSummary> {
    await this.ensureReady()
    return this.cloudPublishStore.saveEnrolledFirstAdminDevice(input)
  }

  /**
   * Start an SSH administrator session challenge using the enrolled device credential and return
   * the signed device proof payload for the native Rust administrator broker.
   * @returns Challenge payload handed to the native Rust broker.
   */
  @Remote
  async beginCloudAdminSessionChallenge(): Promise<CloudAdminChallengeBeginResult> {
    await this.ensureReady()
    return this.cloudPublishStore.beginAdminSessionChallenge()
  }

  /**
   * Revoke the current desktop device on Linux and wipe its local device credentials.
   * @param reason - Optional revocation reason recorded in the Linux audit log.
   * @returns Updated disconnected organization summary.
   */
  @Remote
  async revokeOwnCloudDevice(reason?: string): Promise<CloudOrgConnectionSummary> {
    await this.ensureReady()
    return this.cloudPublishStore.revokeOwnDevice(reason)
  }

  /**
   * Disconnect the local desktop from the organization while keeping local authoring data intact.
   * @returns Updated disconnected organization summary.
   */
  @Remote
  async disconnectCloudOrg(): Promise<CloudOrgConnectionSummary> {
    await this.ensureReady()
    return this.cloudPublishStore.disconnectOrgConnection()
  }

  /**
   * Persist a local cloud-publishing draft so a disconnected user returns straight to their chosen
   * employee or standing team after enrolling into an organization.
   * @param draft - Selected local entity and optional file/audience draft.
   * @returns Updated organization summary carrying the draft.
   */
  @Remote
  async saveCloudPublishDraft(draft: CloudPublishDraft): Promise<CloudOrgConnectionSummary> {
    await this.ensureReady()
    return this.cloudPublishStore.savePublishDraft(draft)
  }

  /**
   * Clear any saved local cloud-publishing draft.
   * @returns Updated organization summary without a pending draft.
   */
  @Remote
  async clearCloudPublishDraft(): Promise<CloudOrgConnectionSummary> {
    await this.ensureReady()
    return this.cloudPublishStore.clearPublishDraft()
  }

  /**
   * Enumerate safe workspace files with byte sizes and SHA-256 digests for the release file picker.
   * @param workspaceDir - Absolute local workspace directory path.
   * @returns Bounded file picker candidate list.
   */
  @Remote
  async listWorkspaceReleaseFiles(workspaceDir: string): Promise<WorkspaceReleaseFileListResult> {
    await this.ensureReady()
    return this.cloudPublishStore.listWorkspaceReleaseFiles(workspaceDir)
  }

  /**
   * Submit an immutable candidate release into Linux's durable approval inbox using the enrolled
   * member device credential (works completely without Feishu).
   * @param input - Release selection, workspace files, audience scope, and optional summary note.
   * @returns Created publication request, staged revision, validation report, and idempotency flag.
   */
  @Remote
  async submitCloudPublicationRequest(input: CloudPublicationRequestSubmitInput): Promise<CloudPublicationRequestSubmitResult> {
    await this.ensureReady()
    return this.cloudPublishStore.submitPublicationRequest(input)
  }

  /**
   * List online employees and the organization publishing policy.
   * @returns The tenant catalog.
   */
  @Remote
  async listSharedEmployees(): Promise<SharedEmployeeCatalog> {
    await this.ensureReady()
    return this.cloudPublishStore.listSharedEmployees()
  }

  /**
   * Publish a reviewed employee directly to the organization.
   * @param input - Selected local revision, reviewed files and confirmed audience.
   * @returns The active employee revision.
   */
  @Remote
  async publishSharedEmployee(input: CloudPublicationRequestSubmitInput): Promise<SharedEmployeePublishResult> {
    await this.ensureReady()
    return this.cloudPublishStore.publishSharedEmployee(input)
  }

  /**
   * List private cloud conversations for this employee and member.
   * @param employeeId - Published employee identifier.
   * @returns Member-owned conversation titles.
   */
  @Remote
  async listSharedEmployeeChats(employeeId: string): Promise<SharedEmployeeChats> {
    await this.ensureReady()
    return this.cloudPublishStore.listSharedEmployeeChats(employeeId)
  }

  /**
   * Read a private conversation from the organization runtime.
   * @param input - Employee and conversation identifiers.
   * @returns The conversation transcript.
   */
  @Remote
  async readSharedEmployeeChat(input: ReadSharedEmployeeChat): Promise<SharedEmployeeChat> {
    await this.ensureReady()
    return this.cloudPublishStore.readSharedEmployeeChat(input)
  }

  /**
   * Send a turn to the employee on Linux.
   * @param input - Message and stable turn identifier.
   * @returns The updated transcript.
   */
  @Remote
  async sendSharedEmployeeMessage(input: SendSharedEmployeeMessage): Promise<SharedEmployeeChat> {
    await this.ensureReady()
    return this.cloudPublishStore.sendSharedEmployeeMessage(input)
  }

  /**
   * List durable publication requests from Linux's server-backed inbox without requiring Feishu.
   * @param filter - Optional status filter or search query (including request ID).
   * @returns Pending count, admin role flag, total count, and full request summaries.
   */
  @Remote
  async listCloudPublicationRequests(filter?: {
    readonly status?: CloudPublicationRequestClient['status'] | undefined
    readonly query?: string | undefined
  }): Promise<CloudPublicationInboxResult> {
    await this.ensureReady()
    return this.cloudPublishStore.listPublicationRequests(filter)
  }

  /**
   * Look up a single durable publication request by exact request ID without requiring Feishu.
   * @param requestId - Publication request UUID.
   * @returns Exact publication request record including diff summary and notification states.
   */
  @Remote
  async getCloudPublicationRequest(requestId: string): Promise<CloudPublicationRequestClient> {
    await this.ensureReady()
    return this.cloudPublishStore.getPublicationRequest(requestId)
  }

  /**
   * Query live web capability readiness, active employee effective grants, monotonic
   * authorization sequence, and active disablements from Linux.
   * @returns Authenticated capability status snapshot, or `null` when unsupported or disconnected.
   */
  @Remote
  async getCloudCapabilityStatus(): Promise<CloudCapabilityStatusClient | null> {
    await this.ensureReady()
    return this.cloudPublishStore.getCapabilityStatus()
  }

  /**
   * List authorized cloud tasks for the enrolled organization device.
   * @param filter - Optional project code filter.
   * @returns Authorized task progress, attachments, and deliverables.
   */
  @Remote
  async listCloudTasks(filter?: { readonly projectCode?: string | undefined }): Promise<readonly CloudAuthorizedTaskClient[]> {
    await this.ensureReady()
    return this.cloudPublishStore.listCloudTasks(filter)
  }

  /**
   * Fetch live progress, attachments, and deliverables for one authorized cloud task.
   * @param taskId - Cloud task identifier.
   * @returns Authorized task details.
   */
  @Remote
  async getCloudTask(taskId: string): Promise<CloudAuthorizedTaskClient> {
    await this.ensureReady()
    return this.cloudPublishStore.getCloudTask(taskId)
  }

  /**
   * List immutable versioned artifacts visible to the enrolled organization device.
   * @param filter - Optional task or project code filter.
   * @returns Authorized artifact versions.
   */
  @Remote
  async listCloudArtifacts(filter?: {
    readonly taskId?: string | undefined
    readonly projectCode?: string | undefined
  }): Promise<readonly CloudArtifactVersionClient[]> {
    await this.ensureReady()
    return this.cloudPublishStore.listCloudArtifacts(filter)
  }

  /**
   * Download and atomically import a digest-verified cloud artifact into a user-owned local folder
   * for local Desktop continuation (never pushes edits back to Linux).
   * @param input - Artifact UUID, destination directory, optional filename, and collision policy.
   * @returns Verified local path, digest, chunk count, and continuation reference.
   */
  @Remote
  async importCloudArtifact(input: CloudArtifactImportInput): Promise<CloudArtifactImportResult> {
    await this.ensureReady()
    const imported = await this.cloudPublishStore.importCloudArtifact(input)
    this.ctx.get('projectWorkspaces')?.recordDownloadedCloudAsset(imported.importedPath, {
      projectCode: imported.projectCode,
      relativePath: imported.fileName,
      downloadedDigest: imported.sha256,
      sourceAudienceScope: imported.sourceAudienceScope ?? 'narrow',
    })
    return imported
  }

  /**
   * List durably persisted local continuation records surviving UI unmount and Desktop reload.
   * @param filter - Optional task ID or project code filter.
   * @returns Persisted local continuation records annotated with file and session availability.
   */
  @Remote
  async listCloudContinuations(filter?: {
    readonly taskId?: string | undefined
    readonly projectCode?: string | undefined
  }): Promise<readonly CloudContinuationRecordClient[]> {
    await this.ensureReady()
    return this.cloudPublishStore.listCloudContinuations(filter)
  }

  /**
   * Verify a persisted local continuation record's regular file and pre-link digest before
   * creating or reopening its local Desktop Session.
   * @param continuationId - Persisted continuation UUID.
   * @returns Verified local continuation record.
   */
  @Remote
  async verifyCloudContinuation(continuationId: string): Promise<CloudContinuationRecordClient> {
    await this.ensureReady()
    return this.cloudPublishStore.verifyCloudContinuation(continuationId)
  }

  /**
   * Persist the verified link between a durable local continuation record and its local Desktop
   * Workspace and Session so the continuation survives reload.
   * @param input - Continuation UUID, local Workspace ID, local Session ID, and Session title.
   * @returns Updated durable local continuation record.
   */
  @Remote
  async linkCloudContinuationSession(input: CloudContinuationLinkInput): Promise<CloudContinuationRecordClient> {
    await this.ensureReady()
    return this.cloudPublishStore.linkCloudContinuationSession(input)
  }

  /**
   * Submit a project-owner private-to-group publication request pinned to exact task, revision,
   * material digest or immutable artifact version, and bound group destination.
   * @param input - Task ID, destination chat ID, payload kind, and text or artifact coordinates.
   * @returns Durable publication record and idempotency flag.
   */
  @Remote
  async requestCloudProjectPublication(input: CloudProjectPublicationRequestInput): Promise<{
    readonly record: CloudProjectPublicationRecordClient
    readonly idempotentReplay: boolean
  }> {
    await this.ensureReady()
    return this.cloudPublishStore.requestCloudProjectPublication(input)
  }

  /**
   * List durable project-owner publication records visible to the enrolled member (separate from host-admin inbox).
   * @param filter - Optional project code or lifecycle state filter.
   * @returns Durable project publication records.
   */
  @Remote
  async listCloudProjectPublications(filter?: {
    readonly projectCode?: string | undefined
    readonly state?: CloudProjectPublicationStateClient | undefined
  }): Promise<readonly CloudProjectPublicationRecordClient[]> {
    await this.ensureReady()
    return this.cloudPublishStore.listCloudProjectPublications(filter)
  }

  /**
   * Look up a single durable project-owner publication record by UUID.
   * @param publicationId - Project publication UUID.
   * @returns Durable publication record with viewer role.
   */
  @Remote
  async getCloudProjectPublication(publicationId: string): Promise<CloudProjectPublicationRecordClient> {
    await this.ensureReady()
    return this.cloudPublishStore.getCloudProjectPublication(publicationId)
  }

  /**
   * Dispatch an approved project-owner publication to its bound group after live pre-send checks.
   * @param publicationId - Project publication UUID.
   * @returns Updated durable publication record.
   */
  @Remote
  async dispatchCloudProjectPublication(publicationId: string): Promise<{ readonly record: CloudProjectPublicationRecordClient }> {
    await this.ensureReady()
    return this.cloudPublishStore.dispatchCloudProjectPublication(publicationId)
  }

  /**
   * Read the truthful Linux Phase C capability readiness snapshot (scheduling, standing teams,
   * declarative workflows, and Feishu/DingTalk per-feature qualification).
   * @returns Verified Phase C readiness snapshot.
   */
  @Remote
  async getCloudPhaseCReadiness(): Promise<CloudPhaseCReadinessClient> {
    await this.ensureReady()
    return this.cloudPublishStore.getCloudPhaseCReadiness()
  }

  /**
   * List durable follow-up clarifications visible to the enrolled organization member.
   * @param filter - Optional project, task, or state filter.
   * @returns Matching clarification records.
   */
  @Remote
  async listCloudClarifications(filter?: {
    readonly projectCode?: string | undefined
    readonly taskId?: string | undefined
    readonly state?: 'pending' | 'answered' | 'expired' | 'cancelled' | undefined
  }): Promise<readonly CloudClarificationClient[]> {
    await this.ensureReady()
    return this.cloudPublishStore.listCloudClarifications(filter)
  }

  /**
   * Answer a pending follow-up clarification as the authorized asker and resume the original task/session.
   * @param input - Clarification UUID and non-empty answer text.
   * @returns Updated clarification record and resumed execution outcome.
   */
  @Remote
  async answerCloudClarification(input: {
    readonly clarificationId: string
    readonly answerText: string
  }): Promise<CloudClarificationAnswerResultClient> {
    await this.ensureReady()
    return this.cloudPublishStore.answerCloudClarification(input)
  }

  /**
   * List durable cloud schedules visible to the enrolled organization member.
   * @param filter - Optional project or lifecycle state filter.
   * @returns Matching schedules.
   */
  @Remote
  async listCloudSchedules(filter?: {
    readonly projectCode?: string | undefined
    readonly state?: 'active' | 'paused' | 'stopped' | 'completed' | undefined
  }): Promise<readonly CloudScheduleClient[]> {
    await this.ensureReady()
    return this.cloudPublishStore.listCloudSchedules(filter)
  }

  /**
   * Fetch one cloud schedule and its occurrence history.
   * @param scheduleRuleId - Schedule UUID.
   * @returns Schedule record and ordered occurrences.
   */
  @Remote
  async getCloudSchedule(scheduleRuleId: string): Promise<{
    readonly schedule: CloudScheduleClient
    readonly occurrences: readonly CloudScheduleOccurrenceClient[]
  }> {
    await this.ensureReady()
    return this.cloudPublishStore.getCloudSchedule(scheduleRuleId)
  }

  /**
   * List scheduled execution & delivery occurrences visible to the enrolled organization member.
   * @param filter - Optional schedule, project, or delivery status filter.
   * @returns Matching occurrence records.
   */
  @Remote
  async listCloudScheduleOccurrences(filter?: {
    readonly scheduleRuleId?: string | undefined
    readonly projectCode?: string | undefined
    readonly deliveryStatus?: 'pending' | 'sent' | 'platform_accepted' | 'uncertain' | 'suppressed' | 'failed' | undefined
  }): Promise<readonly CloudScheduleOccurrenceClient[]> {
    await this.ensureReady()
    return this.cloudPublishStore.listCloudScheduleOccurrences(filter)
  }

  /**
   * Read the tenant's non-secret DingTalk route config, live listener state, participants, and bound groups.
   * @returns DingTalk channel status snapshot.
   */
  @Remote
  async getCloudDingTalkStatus(): Promise<CloudDingTalkOrgStatusClient> {
    await this.ensureReady()
    return this.cloudPublishStore.getCloudDingTalkStatus()
  }

  /**
   * Prepare pinned TLS metadata and a single-use action-bound Ed25519 proof for a designated
   * non-host manager to confirm a project publication decision or uncertain-delivery reconciliation
   * natively without exposing the long-lived device bearer token or private key to the renderer.
   * @param input - Publication UUID, exact intended action, and optional reconciliation coordinates.
   * @returns Live publication record, pinned TLS trust anchor, and single-use `actionProof`.
   */
  @Remote
  async prepareCloudProjectPublicationBroker(
    input: CloudProjectPublicationBrokerPrepareInput,
  ): Promise<CloudProjectPublicationBrokerContext> {
    await this.ensureReady()
    return this.cloudPublishStore.prepareCloudProjectPublicationBroker(input)
  }

  /**
   * Read the versioned Phase D institution connector readiness snapshot.
   * @returns Phase D readiness snapshot, or null when the connected server does not support manifest v5.
   */
  @Remote
  async getCloudPhaseDReadiness(): Promise<CloudPhaseDReadinessClient | null> {
    await this.ensureReady()
    return this.cloudPublishStore.getPhaseDReadiness()
  }

  /**
   * List enrolled non-secret Phase D connector resources visible to this enrolled device.
   * @param filter - Optional projectCode filter.
   * @returns Enrolled connector resource records.
   */
  @Remote
  async listCloudConnectorResources(
    filter?: { readonly projectCode?: string | undefined },
  ): Promise<readonly CloudConnectorResourceClient[]> {
    await this.ensureReady()
    return this.cloudPublishStore.listConnectorResources(filter)
  }

  /**
   * Preview one configured Feishu Base record with strict field projection under caller permissions.
   * @param resourceId - Enrolled connector resource identifier.
   * @returns Strictly projected fields and canonical digest.
   */
  @Remote
  async previewCloudConnectorResource(resourceId: string): Promise<CloudConnectorPreviewClient> {
    await this.ensureReady()
    return this.cloudPublishStore.previewConnectorResource(resourceId)
  }

  /**
   * Prepare an inert single-field business write intent for Desktop approval.
   * @param input - Target resource ID, proposed plain-text marker value, and optional metadata.
   * @returns Persisted `prepared` write record.
   */
  @Remote
  async prepareCloudConnectorWrite(input: CloudConnectorWritePrepareInput): Promise<CloudConnectorWriteClient> {
    await this.ensureReady()
    return this.cloudPublishStore.prepareConnectorWrite(input)
  }

  /**
   * List durable Phase D connector write intents visible to this enrolled device.
   * @param filter - Optional project, resource, task, or state filter.
   * @returns Matching durable write records.
   */
  @Remote
  async listCloudConnectorWrites(filter?: {
    readonly projectCode?: string | undefined
    readonly resourceId?: string | undefined
    readonly taskId?: string | undefined
    readonly state?: CloudConnectorWriteClient['state'] | undefined
  }): Promise<readonly CloudConnectorWriteClient[]> {
    await this.ensureReady()
    return this.cloudPublishStore.listConnectorWrites(filter)
  }

  /**
   * Prepare pinned TLS metadata and a single-use action-bound Ed25519 proof for native
   * Desktop confirmation of a Phase D connector write decision or reconciliation.
   * @param input - Write UUID and exact action (`approve`, `reject`, or `reconcile`).
   * @returns Live write record, pinned TLS trust anchor, and single-use `actionProof`.
   */
  @Remote
  async prepareCloudConnectorWriteBroker(
    input: CloudConnectorWriteBrokerPrepareInput,
  ): Promise<CloudConnectorWriteBrokerContext> {
    await this.ensureReady()
    return this.cloudPublishStore.prepareConnectorWriteBroker(input)
  }

  /**
   * Execute an already-approved Phase D connector write after live pre-dispatch rechecks.
   * @param input - Write UUID and optional expected binding digest.
   * @returns Durable post-dispatch write record and idempotent replay flag.
   */
  @Remote
  async executeCloudConnectorWrite(input: {
    readonly writeId: string
    readonly expectedBindingDigest?: string | undefined
  }): Promise<{ readonly write: CloudConnectorWriteClient; readonly idempotentReplay: boolean }> {
    await this.ensureReady()
    return this.cloudPublishStore.executeConnectorWrite(input)
  }

  /** Register a generic card kind on the existing Feishu connection.
   * @param kind - Explicit card action kind.
   * @param consumer - Callback receiving normalized SDK identity and the configured binding.
   * @returns Registration disposer; the caller owns its effect lifetime.
   */
  registerCardConsumer(kind: string, consumer: CardConsumer): () => void {
    if (this.closed) throw new Error('Desktop IM is closed')
    return this.cardConsumers.register(kind, consumer)
  }

  /** Read the already-owned online Feishu card channel.
   * @returns Current channel, or undefined while disabled, offline or closing.
   */
  cardChannel(): CardChannel | undefined {
    return this.closed ? undefined : this.controllers.get('feishu')?.cards()
  }

  private isClosed(): boolean {
    return this.closed
  }

  private ensureReady(): Promise<void> {
    if (this.isClosed()) return Promise.reject(new RemoteError('desktopIm/closed', 'Desktop IM is closed', {}))
    if (this.bootstrapped) return Promise.resolve()
    if (this.bootstrapping !== undefined) return this.bootstrapping
    const run = this.bootstrap().finally(() => {
      if (this.bootstrapping === run) this.bootstrapping = undefined
    })
    this.bootstrapping = run
    return run
  }

  private async bootstrap(): Promise<void> {
    let acquired: DesktopImLease | undefined
    try {
      await mkdir(this.directory, { recursive: true, mode: 0o700 })
      if (this.isClosed()) throw new RemoteError('desktopIm/closed', 'Desktop IM is closed', {})
      try {
        acquired = DesktopImLease.acquire(this.directory)
      } catch (error) {
        if (isOwnershipBusyError(error)) {
          this.ctx.logger.error('Desktop IM settings ownership could not be acquired')
          throw new RemoteError(
            'desktopIm/ownership-busy',
            'Desktop IM settings ownership is held by another desktop companion process',
            {},
          )
        }
        throw error
      }
      this.lease = acquired
      if (this.isClosed()) throw new RemoteError('desktopIm/closed', 'Desktop IM is closed', {})
      await this.roomStore.load()
      if (this.isClosed()) throw new RemoteError('desktopIm/closed', 'Desktop IM is closed', {})
      await this.cloudPublishStore.load()
      if (this.isClosed()) throw new RemoteError('desktopIm/closed', 'Desktop IM is closed', {})
      await Promise.all([...this.controllers.entries()].map(([channel, controller]) => controller.load(
        channel === 'feishu'
          ? config => this.cloudPublishStore.hasTransferHold(config.appId)
          : undefined,
      ).catch(() => {
        this.ctx.logger.error('Desktop IM channel settings could not be loaded')
      })))
      await this.cloudPublishStore.reconcileTransferredLocalListener()
      this.bootstrapped = true
    } catch (error) {
      if (acquired !== undefined && !this.isClosed()) {
        acquired.release()
        if (this.lease === acquired) this.lease = undefined
      }
      if (error instanceof RemoteError) throw error
      this.ctx.logger.error('Desktop IM local settings could not initialize')
      throw new RemoteError('desktopIm/bootstrap-failed', 'Desktop IM local settings could not initialize', {})
    }
  }

  private scheduleFeishuFirstDmCompletion(attemptId: string): void {
    if (this.closed) return
    const op = this.cloudPublishStore.runWithLocalFeishuListenerGuard(authorizeAppId =>
      this.controller('feishu').completeFeishuPendingFirstDm(attemptId, {
        authorizeAppId,
        onAwaitingFirstDmCaptured: (nextAttemptId) => {
          this.scheduleFeishuFirstDmCompletion(nextAttemptId)
        },
      }),
    ).then(() => undefined, () => undefined)
    this.activeQrBackgroundPolls.add(op)
    void op.finally(() => { this.activeQrBackgroundPolls.delete(op) })
  }

  private async resolveQrExecutionDefaults(
    parsed: BeginFeishuQrInput,
  ): Promise<{ readonly cwd: string; readonly provider: string; readonly model: string }> {
    let cwd: string
    if (parsed.cwd !== undefined) {
      cwd = await this.preflightQrWorkspace(parsed.cwd, parsed.fixWorkspacePermissions === true)
    } else {
      const standaloneDir = join(this.directory, 'workspaces', 'feishu')
      await mkdir(standaloneDir, { recursive: true, mode: 0o700 })
      if (process.platform !== 'win32') await chmod(standaloneDir, 0o700)
      cwd = await this.preflightQrWorkspace(standaloneDir, false)
    }

    const providers = this.ctx.llm.listProviders()
    const firstProvider = providers[0]
    if (firstProvider === undefined) {
      throw new RemoteError(
        'desktopIm/provider-unconfigured',
        'Configure a model provider in Settings → Models first',
        {},
      )
    }
    const defaultModelSvc: unknown = this.ctx.get('agentDefaultModel')
    const defaultSelection = isAgentDefaultModelReader(defaultModelSvc)
      ? defaultModelSvc.currentSelection()
      : undefined
    const provider = parsed.provider
      ?? (defaultSelection !== undefined && providers.some(p => p.id === defaultSelection.provider)
        ? defaultSelection.provider
        : providers.find(p => p.id === 'deepseek-official')?.id ?? firstProvider.id)

    let model = parsed.model
    if (model === undefined) {
      if (defaultSelection !== undefined && defaultSelection.provider === provider && defaultSelection.model.trim() !== '') {
        model = defaultSelection.model.trim()
      } else if (typeof this.ctx.llm.listModels === 'function') {
        const catalog = await this.ctx.llm.listModels(provider).catch(() => [])
        model = catalog.find(m => m.id === 'deepseek-chat')?.id ?? catalog[0]?.id ?? 'deepseek-chat'
      } else {
        model = 'deepseek-chat'
      }
    }
    return { cwd, provider, model }
  }

  private async preflightQrWorkspace(rawCwd: string, fixPermissions: boolean): Promise<string> {
    if (!isAbsolute(rawCwd)) throw new Error('Select an absolute workspace directory')
    const cwd = await realpath(rawCwd)
    let info = await stat(cwd)
    if (!info.isDirectory() || (process.getuid && info.uid !== process.getuid())) {
      throw new Error('Select a workspace owned by this desktop user')
    }
    if (process.platform !== 'win32' && (info.mode & 0o077) !== 0) {
      if (fixPermissions) {
        await chmod(cwd, 0o700)
        info = await stat(cwd)
      }
      if ((info.mode & 0o077) !== 0) {
        throw new RemoteError(
          'desktopIm/workspace-permissions-insecure',
          'Workspace folder must be private to this desktop user (0700) before creating a Feishu bot',
          { cwd, modeOctal: (info.mode & 0o777).toString(8) },
        )
      }
    }
    return cwd
  }

  private controller(channel: ImChannel): ImConnectionController {
    if (this.closed) throw new Error('Desktop IM is closed')
    const controller = this.controllers.get(channelSchema.parse(channel))
    if (!controller) throw new Error('Unsupported IM channel')
    return controller
  }
}

function isAgentDefaultModelReader(
  value: unknown,
): value is { currentSelection(): { readonly provider: string; readonly model: string } } {
  return value !== null
    && typeof value === 'object'
    && 'currentSelection' in value
    && typeof (value as { currentSelection?: unknown }).currentSelection === 'function'
}

function classifyQrError(
  error: unknown,
  aborted: boolean,
): 'cancelled' | 'expired' | 'network' | 'rejected' {
  if (aborted) return 'cancelled'
  if (error !== null && typeof error === 'object' && 'code' in error && typeof error.code === 'string') {
    if (error.code === 'abort') return 'cancelled'
    if (error.code === 'expired_token') return 'expired'
    if (error.code === 'access_denied') return 'rejected'
  }
  return 'network'
}

function isOwnershipBusyError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const sqlite = error as Error & { errcode?: unknown; code?: unknown }
  if (sqlite.errcode === 5 || sqlite.errcode === 6) return true
  return /database is locked|SQLITE_BUSY/i.test(error.message)
}
