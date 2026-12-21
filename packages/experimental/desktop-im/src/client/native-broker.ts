/**
 * Typed browser client for the OS-isolated native desktop administrator broker
 * (`window.__DSH_ADMIN_BROKER__` exposed directly via Tauri IPC, bypassing the Node companion).
 *
 * Fails closed (`isolated: false`, `ISOLATION_UNAVAILABLE`) whenever the native desktop
 * broker is absent (for example in browser-only web mode or unsupported platforms).
 *
 * @module @deepseek-ai/dsh-experimental-desktop-im/client/native-broker
 */

import { z } from 'zod'
import {
  cloudWebProviderProbeClientSchema,
  residentAdminEndpointUrlClientSchema,
  residentAdminSha256ClientSchema,
} from '../cloud-publish-schema.ts'

/** Platform isolation capability status returned by the native Rust broker. */
export const adminIsolationStatusSchema = z.object({
  isolated: z.boolean(),
  platform: z.string().min(1),
  mechanism: z.string().nullable().optional(),
  code: z.string().nullable().optional(),
  reason: z.string().nullable().optional(),
  verifiedPeerPid: z.number().int().positive().nullable().optional(),
}).strict()

/** Parsed OS-level administrator isolation status. */
export type AdminIsolationStatusClient = z.infer<typeof adminIsolationStatusSchema>

/** Redacted summary of an active in-RAM SSH-verified administrator session (zero raw bearer token). */
export const redactedAdminSessionSchema = z.object({
  sessionId: z.string().min(1),
  tenantId: z.string().min(1),
  organizationName: z.string().min(1),
  memberId: z.string().min(1),
  deviceId: z.string().min(1),
  endpointUrl: z.string().min(1),
  expiresAt: z.string().min(1),
  grantGeneration: z.number().int().positive(),
  registerGeneration: z.number().int().positive(),
}).strict()

/** Redacted administrator session metadata. */
export type RedactedAdminSessionClient = z.infer<typeof redactedAdminSessionSchema>

/** Result of probing an SSH server's host key against the broker's dedicated `known_hosts`. */
export const sshHostKeyProbeResultSchema = z.object({
  status: z.enum(['new_host', 'matched', 'mismatch']),
  code: z.string().nullable().optional(),
  host: z.string().min(1),
  port: z.number().int().positive(),
  keyType: z.string().min(1),
  publicKeyLine: z.string().min(1),
  fingerprintSha256: z.string().min(1),
  expectedFingerprintSha256: z.string().nullable().optional(),
}).strict()

/** Parsed SSH host-key probe outcome. */
export type SshHostKeyProbeClient = z.infer<typeof sshHostKeyProbeResultSchema>

/** Result of executing restricted SSH administrator challenge verification. */
export const sshVerifyChallengeResultSchema = z.object({
  verified: z.boolean(),
  challengeId: z.string().min(1),
  memberId: z.string().min(1),
  verifiedSshPrincipal: z.string().nullable().optional(),
  rejectedUnauthorizedPeers: z.number().int().nonnegative(),
  hostResponse: z.unknown(),
}).strict()

/** Parsed restricted SSH challenge verification outcome. */
export type SshVerifyChallengeClient = z.infer<typeof sshVerifyChallengeResultSchema>

/** Result of exchanging a verified SSH challenge into Rust broker RAM. */
export const exchangeAdminSessionResultSchema = z.object({
  session: redactedAdminSessionSchema,
  enrollment: z.record(z.string(), z.unknown()).nullable().optional(),
}).strict()

/** Parsed session exchange result (never contains `sessionToken`). */
export type ExchangeAdminSessionClient = z.infer<typeof exchangeAdminSessionResultSchema>

/** Exact confirmation binding validated by the native OS confirmation prompt. */
export interface AdminConfirmationSpecClient {
  readonly action:
    | 'enable_direct_publish'
    | 'disable_direct_publish'
    | 'unpublish_employee'
    | 'approve_publication'
    | 'reject_publication'
    | 'activate_revision'
    | 'rollback_revision'
    | 'disable_employee_capability'
    | 'revoke_member'
    | 'revoke_device'
    | 'confirm_group_binding'
    | 'release_feishu_app'
    | 'grant_feishu_participant'
    | 'revoke_feishu_participant'
    | 'create_cloud_schedule'
    | 'update_cloud_schedule'
    | 'stop_cloud_schedule'
    | 'trigger_cloud_schedule'
    | 'reconcile_cloud_schedule'
    | 'set_schedule_ceilings'
    | 'provision_project_identity'
    | 'rotate_project_identity'
    | 'renew_project_identity'
    | 'disable_project_identity'
    | 'enable_project_identity'
    | 'revoke_project_identity'
    | 'emergency_disable_schedule'
    | 'configure_dingtalk_route'
    | 'grant_dingtalk_participant'
    | 'revoke_dingtalk_participant'
    | 'confirm_dingtalk_group'
    | 'revoke_dingtalk_group'
    | 'enroll_connector_resource'
    | 'revoke_connector_resource'
    | 'disable_connector_capability'
    | 'bind_connector_credential'
    | 'revoke_connector_credential'
  readonly organizationName: string
  readonly requestId?: string | undefined
  readonly candidateRevisionId?: string | undefined
  readonly manifestDigest?: string | undefined
  readonly audienceScope?: 'narrow' | 'project_members' | 'organization_wide' | undefined
  readonly audienceSummary: string
}

/** Exact confirmation binding for approving, rejecting, or reconciling a Phase D connector write. */
export interface ConnectorWriteConfirmationSpecClient {
  readonly action: 'approve_connector_write' | 'reject_connector_write' | 'reconcile_connector_write'
  readonly organizationName: string
  readonly projectCode: string
  readonly writeId: string
  readonly resourceId: string
  readonly recordId: string
  readonly fieldId: string
  readonly fieldName: string
  readonly proposedValueSha256: string
  readonly bindingDigest: string
  readonly audience: 'private' | 'group'
  readonly audienceSummary: string
}

/** Exact confirmation binding for a P2 designated project manager mutating a project-owned schedule. */
export interface ProjectScheduleConfirmationSpecClient {
  readonly action:
    | 'create_project_schedule'
    | 'update_project_schedule'
    | 'stop_project_schedule'
    | 'trigger_project_schedule'
    | 'reconcile_project_schedule'
  readonly organizationName: string
  readonly projectCode: string
  readonly targetId: string
  readonly bindingDigest: string
  readonly audienceSummary: string
}

/** Exact confirmation binding for a designated non-host project manager deciding or reconciling a project publication. */
export interface ProjectPublicationConfirmationSpecClient {
  readonly action: 'approve_project_publication' | 'reject_project_publication' | 'reconcile_project_publication'
  readonly organizationName: string
  readonly projectCode: string
  readonly publicationId: string
  readonly taskId: string
  readonly revisionId: string
  readonly destinationChatId: string
  readonly bindingDigest: string
  readonly payloadKind: 'text_summary' | 'artifact_version'
  readonly summarySha256?: string | undefined
  readonly artifactId?: string | undefined
  readonly artifactVersion?: number | undefined
  readonly artifactSha256?: string | undefined
  readonly audienceSummary: string
  readonly audienceScope?: 'narrow' | 'project_members' | 'organization_wide' | undefined
}

/** Structured response from a broker-executed HTTPS admin API request. */
export const adminBrokerApiResponseSchema = z.object({
  statusCode: z.number().int().nonnegative(),
  body: z.unknown(),
}).strict()

/** Parsed response from the native Rust broker HTTPS client. */
export type AdminBrokerApiResponseClient = z.infer<typeof adminBrokerApiResponseSchema>

/** Result of restricted SSH deployment (`octopus-ssh-deploy`) + post-SSH TLS 1.3 verification. */
export const sshInstallResultSchema = z.object({
  deploySummary: z.record(z.string(), z.unknown()),
  httpsVerifiedAfterSshClose: z.boolean(),
  rejectedUnauthorizedPeers: z.number().int().nonnegative(),
}).strict()

/** Parsed guided SSH installation result. */
export type SshInstallClient = z.infer<typeof sshInstallResultSchema>

const bootstrapIdentitySchema = z.object({ keyId: z.string().min(1), name: z.string().min(1) }).strict()

const discoveryBase = z.object({ connectionId: z.string().min(1) })
const discoverySchema = z.discriminatedUnion('state', [
  discoveryBase.extend({ state: z.literal('new'), organizationName: z.string().min(1).optional() }),
  discoveryBase.extend({
    state: z.literal('legacy'),
    organizationName: z.string().min(1),
    firstAdminMemberId: z.string().min(1),
  }),
  discoveryBase.extend({
    state: z.literal('installed'),
    tenantId: z.string().min(1),
    organizationName: z.string().min(1),
    firstAdminMemberId: z.string().min(1),
    enrolled: z.boolean(),
    canResume: z.boolean().optional(),
    hardwareRequired: z.boolean(),
  }),
])

const nativeEnrollmentSchema = z.object({
  session: redactedAdminSessionSchema,
  endpointUrl: residentAdminEndpointUrlClientSchema,
  caCertPem: z.string().min(1),
  serverCertSha256: residentAdminSha256ClientSchema,
  enrollment: z.object({
    device: z.object({ publicKeyFingerprint: residentAdminSha256ClientSchema }),
    deviceToken: z.string().min(1),
  }),
})

/** Result of a native file selection. The private key path remains with the native broker. */
export type LinuxBootstrapIdentity = z.infer<typeof bootstrapIdentitySchema>

/** Verified server installation and enrollment status. */
export type LinuxDiscovery = z.infer<typeof discoverySchema>

/** A pinned host and native SSH identity chosen for server setup. */
export interface LinuxDiscoveryInput {
  readonly host: string
  readonly port: number
  readonly sshUser: string
  readonly keyId: string
}

/** Identifiers of a previously registered server on this desktop. */
export interface SavedLinuxConnection {
  readonly tenantId: string
  readonly endpointUrl: string
  readonly serverCertSha256: string
}

/** Non-secret inputs for a model action on a registered administrator device. */
export interface CloudModelAction {
  readonly connection: SavedLinuxConnection
  readonly action: 'configure' | 'test'
  readonly model: string
}

/** Non-secret inputs for inspecting, testing, configuring, or rotating the Linux web search key. */
export interface CloudWebSearchAction {
  readonly connection: SavedLinuxConnection
  readonly action: 'status' | 'test' | 'configure' | 'rotate'
}

/** Redacted receipt returned by the native broker for Linux web search credential actions. */
export const cloudWebSearchStatusResultSchema = z.object({
  providerId: z.literal('deepseek-search-api'),
  credentialPresent: z.boolean(),
  tested: z.boolean(),
  lastProbe: cloudWebProviderProbeClientSchema.nullable(),
}).strict()

/** Parsed redacted web search credential status from the native broker. */
export type CloudWebSearchStatusClient = z.infer<typeof cloudWebSearchStatusResultSchema>

/** Explicit transport and trust state of a saved Linux connection. */
export const savedLinuxConnectionStateSchema = z.enum([
  'connected',
  'reconnecting',
  'service_unavailable',
  'disconnected',
  'device_revoked',
  'trust_changed',
  'key_unavailable',
])

/** Saved Linux connection state tag. */
export type SavedLinuxConnectionStateClient = z.infer<typeof savedLinuxConnectionStateSchema>

/** Redacted live transport health and independent admin session state for a saved Linux server. */
export const savedLinuxConnectionStatusSchema = z.object({
  tenantId: z.string().min(1),
  organizationName: z.string().min(1),
  endpointUrl: residentAdminEndpointUrlClientSchema,
  serverCertSha256: residentAdminSha256ClientSchema,
  firstAdminMemberId: z.string().min(1),
  host: z.string().min(1),
  port: z.number().int().positive(),
  sshUser: z.string().min(1),
  keyName: z.string(),
  state: savedLinuxConnectionStateSchema,
  reasonCode: z.string().nullable().optional(),
  recoveryAction: z.string().nullable().optional(),
  disconnected: z.boolean(),
  tunnelAlive: z.boolean(),
  serviceReachable: z.boolean(),
  adminSessionActive: z.boolean(),
  adminSessionExpiresAt: z.string().nullable().optional(),
  inFlight: z.boolean(),
  nextRetryInMs: z.number().int().nonnegative().nullable().optional(),
  lastCheckedAtMs: z.number().int().nonnegative().nullable().optional(),
}).strict()

/** Redacted saved Linux connection status snapshot. */
export type SavedLinuxConnectionStatusClient = z.infer<typeof savedLinuxConnectionStatusSchema>

/** Request options for querying or forcing reconnection of a saved Linux server. */
export interface SavedLinuxStatusInput {
  readonly connection?: SavedLinuxConnection | undefined
  readonly reconnect?: boolean | undefined
}

/** Non-secret inputs for testing, configuring, or rotating cloud Feishu ingress on Linux. */
export interface CloudFeishuAction {
  readonly connection: SavedLinuxConnection
  readonly action: 'test' | 'configure' | 'rotate'
  readonly appId?: string | undefined
  readonly domain?: 'https://open.feishu.cn' | 'https://open.larksuite.com' | undefined
}

/** Redacted Linux helper receipt. Testing an unconfigured listener returns a successful receipt without an App ID. */
export const cloudFeishuStatusResultSchema = z.object({
  ok: z.literal(true),
  configured: z.boolean(),
  appId: z.string().min(1).nullable(),
  botOpenId: z.string().min(1).nullable(),
  botName: z.string().nullable(),
  credentials: z.enum(['verified', 'missing']),
  platformConnectivity: z.enum(['verified', 'not_checked']),
  websocket: z.enum(['connected', 'connecting', 'disconnected', 'stopped', 'not_configured', 'unknown']),
  routeReadiness: z.enum(['ready', 'not_ready', 'needs_reconcile', 'unreachable', 'standalone', 'not_configured']),
  listenerState: z.enum(['active', 'stopped', 'not_configured', 'unknown']),
  standaloneReconciled: z.boolean(),
  rolledBack: z.literal(false),
}).strict()

/** Parsed redacted result of a cloud Feishu ingress administration action. */
export type CloudFeishuStatusClient = z.infer<typeof cloudFeishuStatusResultSchema>

/** Non-secret inputs for the saved Linux server's DingTalk Stream integration. */
export type CloudDingTalkAction =
  | { readonly connection: SavedLinuxConnection; readonly action: 'test' }
  | {
    readonly connection: SavedLinuxConnection
    readonly action: 'configure'
    readonly clientId: string
    readonly corpId: string
    readonly senderId?: string | undefined
    readonly conversationId?: string | undefined
    readonly allowGroupOriginalReply?: boolean | undefined
    readonly proactiveDeliveryEnabled?: boolean | undefined
    readonly robotCode?: string | undefined
  }

/** Reject unexpected fields so the native receipt carries no application secret. */
const cloudDingTalkStatusResultSchema = z.object({
  ok: z.literal(true),
  configured: z.boolean(),
  clientId: z.string().min(1).nullable(),
  corpId: z.string().min(1).nullable(),
  senderId: z.string().min(1).nullable(),
  conversationId: z.string().min(1).nullable(),
  allowGroupOriginalReply: z.boolean().default(false),
  proactiveDeliveryEnabled: z.boolean().default(false),
  robotCode: z.string().min(1).nullable().default(null),
  credentials: z.enum(['verified', 'missing']),
  listenerState: z.enum(['active', 'stopped', 'not_configured']),
  rolledBack: z.literal(false),
}).strict()

/** Redacted configuration and listener state for the saved Linux server. */
export type CloudDingTalkStatusClient = z.infer<typeof cloudDingTalkStatusResultSchema>

/** Completed native enrollment and ordinary member credential for the companion. */
export type LinuxEnrollment = z.infer<typeof nativeEnrollmentSchema>

/** Browser-safe client interface to the OS-isolated native administrator broker. */
export interface NativeAdminBrokerClient {
  cloudModel(this: void, args: CloudModelAction): Promise<void>
  cloudWebSearch(this: void, args: CloudWebSearchAction): Promise<CloudWebSearchStatusClient>
  cloudFeishu(this: void, args: CloudFeishuAction): Promise<CloudFeishuStatusClient>
  cloudDingTalk(this: void, args: CloudDingTalkAction): Promise<CloudDingTalkStatusClient>
  savedLinuxStatus(this: void, args?: SavedLinuxStatusInput): Promise<SavedLinuxConnectionStatusClient | null>
  reconnectSavedLinux(this: void, args: SavedLinuxConnection): Promise<SavedLinuxConnectionStatusClient>
  updateSavedLinuxKey(this: void, args: SavedLinuxConnection): Promise<SavedLinuxConnectionStatusClient>
  installSavedLinux(this: void, args: SavedLinuxConnection): Promise<void>
  resumeSavedLinux(this: void, args: SavedLinuxConnection): Promise<LinuxEnrollment>
  disconnectSavedLinux(this: void, args: SavedLinuxConnection): Promise<void>
  pickBootstrapIdentity(this: void): Promise<LinuxBootstrapIdentity | null>
  discoverLinux(this: void, args: LinuxDiscoveryInput): Promise<LinuxDiscovery>
  installLinux(this: void, args: { connectionId: string; organizationName: string }): Promise<void>
  enrollLinux(this: void, args: { connectionId: string }): Promise<LinuxEnrollment>
  isolationStatus(this: void): Promise<AdminIsolationStatusClient>
  sessionStatus(this: void, tenantId: string): Promise<RedactedAdminSessionClient | null>
  clearSession(this: void, tenantId?: string): Promise<void>
  probeSshHostKey(this: void, host: string, port?: number): Promise<SshHostKeyProbeClient>
  trustSshHostKey(this: void, args: {
    readonly host: string
    readonly port?: number | undefined
    readonly publicKeyLine: string
    readonly expectedFingerprintSha256: string
  }): Promise<SshHostKeyProbeClient>
  sshVerifyChallenge(this: void, args: {
    readonly host: string
    readonly port?: number | undefined
    readonly sshUser: string
    readonly identityPath?: string | undefined
    readonly tenantId: string
    readonly challengeId: string
    readonly nonce: string
    readonly memberId: string
    readonly deviceId: string
    readonly publicKeyFingerprint: string
  }): Promise<SshVerifyChallengeClient>
  exchangeAdminSession(this: void, args: {
    readonly endpointUrl: string
    readonly caCertPem: string
    readonly serverCertSha256: string
    readonly mode: 'first_admin' | 'exchange'
    readonly deviceToken?: string | undefined
    readonly body: Record<string, unknown>
  }): Promise<ExchangeAdminSessionClient>
  privilegedRequest(this: void, args: {
    readonly tenantId: string
    readonly endpointUrl: string
    readonly caCertPem?: string | undefined
    readonly serverCertSha256?: string | undefined
    readonly path: string
    readonly body: Record<string, unknown>
    readonly confirmation: AdminConfirmationSpecClient
  }): Promise<AdminBrokerApiResponseClient>
  adminApiRequest(this: void, args: {
    readonly tenantId: string
    readonly endpointUrl: string
    readonly caCertPem?: string | undefined
    readonly serverCertSha256?: string | undefined
    readonly path: string
    readonly body: Record<string, unknown>
  }): Promise<AdminBrokerApiResponseClient>
  confirmProjectPublication(this: void, args: {
    readonly endpointUrl: string
    readonly caCertPem: string
    readonly serverCertSha256: string
    readonly actionProof: {
      readonly deviceId: string
      readonly challengeId: string
      readonly signatureBase64: string
      readonly expiresAt: string
    }
    readonly path: '/v1/org/project-publications/decide' | '/v1/org/project-publications/reconcile'
    readonly body: Record<string, unknown>
    readonly confirmation: ProjectPublicationConfirmationSpecClient
  }): Promise<AdminBrokerApiResponseClient>
  confirmConnectorWrite?(this: void, args: {
    readonly endpointUrl: string
    readonly caCertPem: string
    readonly serverCertSha256: string
    readonly actionProof: {
      readonly deviceId: string
      readonly challengeId: string
      readonly signatureBase64: string
      readonly expiresAt: string
    }
    readonly path: '/v1/org/connectors/writes/decide' | '/v1/org/connectors/writes/reconcile'
    readonly body: Record<string, unknown>
    readonly confirmation: ConnectorWriteConfirmationSpecClient
  }): Promise<AdminBrokerApiResponseClient>
  confirmProjectSchedule?(this: void, args: {
    readonly endpointUrl: string
    readonly caCertPem: string
    readonly serverCertSha256: string
    readonly actionProof: {
      readonly deviceId: string
      readonly challengeId: string
      readonly signatureBase64: string
      readonly expiresAt: string
    }
    readonly path:
      | '/v1/org/projects/schedules/create'
      | '/v1/org/projects/schedules/update'
      | '/v1/org/projects/schedules/stop'
      | '/v1/org/projects/schedules/trigger'
      | '/v1/org/projects/schedules/reconcile'
    readonly body: Record<string, unknown>
    readonly confirmation: ProjectScheduleConfirmationSpecClient
  }): Promise<AdminBrokerApiResponseClient>
  sshInstall(this: void, args: {
    readonly host: string
    readonly port?: number | undefined
    readonly sshUser: string
    readonly identityPath?: string | undefined
    readonly grantId: string
    readonly bundleSource: string
    readonly manifestSha256: string
    readonly organizationName: string
    readonly firstAdminMemberId: string
    readonly verifyHttpsAfterClose?: boolean | undefined
  }): Promise<SshInstallClient>
}

interface RawWindowAdminBroker {
  cloudModel(args: CloudModelAction): Promise<unknown>
  cloudWebSearch(args: CloudWebSearchAction): Promise<unknown>
  cloudFeishu(args: CloudFeishuAction): Promise<unknown>
  cloudDingTalk(args: CloudDingTalkAction): Promise<unknown>
  savedLinuxStatus(args: Record<string, unknown>): Promise<unknown>
  reconnectSavedLinux(args: SavedLinuxConnection): Promise<unknown>
  updateSavedLinuxKey(args: SavedLinuxConnection): Promise<unknown>
  installSavedLinux(args: SavedLinuxConnection): Promise<unknown>
  resumeSavedLinux(args: SavedLinuxConnection): Promise<unknown>
  disconnectSavedLinux(args: SavedLinuxConnection): Promise<unknown>
  pickBootstrapIdentity(): Promise<unknown>
  discoverLinux(args: LinuxDiscoveryInput): Promise<unknown>
  installLinux(args: { connectionId: string; organizationName: string }): Promise<unknown>
  enrollLinux(args: { connectionId: string }): Promise<unknown>
  isolationStatus(): Promise<unknown>
  sessionStatus(tenantId: string): Promise<unknown>
  clearSession(tenantId?: string): Promise<void>
  probeSshHostKey(host: string, port?: number): Promise<unknown>
  trustSshHostKey(args: Record<string, unknown>): Promise<unknown>
  sshVerifyChallenge(args: Record<string, unknown>): Promise<unknown>
  exchangeAdminSession(args: Record<string, unknown>): Promise<unknown>
  privilegedRequest(args: Record<string, unknown>): Promise<unknown>
  adminApiRequest(args: Record<string, unknown>): Promise<unknown>
  confirmProjectPublication(args: Record<string, unknown>): Promise<unknown>
  confirmConnectorWrite?(args: Record<string, unknown>): Promise<unknown>
  confirmProjectSchedule?(args: Record<string, unknown>): Promise<unknown>
  sshInstall(args: Record<string, unknown>): Promise<unknown>
}

function getRawWindowBroker(): RawWindowAdminBroker | undefined {
  const win = globalThis as { __DSH_ADMIN_BROKER__?: RawWindowAdminBroker }
  return win.__DSH_ADMIN_BROKER__
}

const FAIL_CLOSED_STATUS: AdminIsolationStatusClient = {
  isolated: false,
  platform: 'web',
  mechanism: null,
  code: 'ISOLATION_UNAVAILABLE',
  reason: 'OS-level administrator isolation requires the native Octopus Desktop application.',
  verifiedPeerPid: null,
}

function unavailableError(): Error {
  return new Error('ISOLATION_UNAVAILABLE: native desktop administrator broker is unavailable in this environment')
}

/**
 * Resolve the browser-side native administrator broker client backed by Tauri IPC.
 * Returns a fail-closed client when running outside the native Tauri desktop shell.
 *
 * @returns Typed native administrator broker client.
 */
export function createWindowNativeAdminBroker(): NativeAdminBrokerClient {
  return {
    cloudModel: async (args) => {
      const raw = getRawWindowBroker()
      if (!raw) throw unavailableError()
      z.object({ tested: z.literal(true), model: z.literal(args.model) }).parse(await raw.cloudModel(args))
    },
    cloudWebSearch: async (args) => {
      const raw = getRawWindowBroker()
      if (!raw) throw unavailableError()
      return cloudWebSearchStatusResultSchema.parse(await raw.cloudWebSearch(args))
    },
    cloudFeishu: async (args) => {
      const raw = getRawWindowBroker()
      if (!raw) throw unavailableError()
      return cloudFeishuStatusResultSchema.parse(await raw.cloudFeishu(args))
    },
    cloudDingTalk: async (args) => {
      const raw = getRawWindowBroker()
      if (!raw) throw unavailableError()
      return cloudDingTalkStatusResultSchema.parse(await raw.cloudDingTalk(args))
    },
    savedLinuxStatus: async (args = {}) => {
      const raw = getRawWindowBroker()
      if (!raw) return null
      const payload: Record<string, unknown> = {}
      if (args.connection !== undefined) payload.connection = args.connection
      if (args.reconnect !== undefined) payload.reconnect = args.reconnect
      const value = await raw.savedLinuxStatus(payload)
      return value === null || value === undefined ? null : savedLinuxConnectionStatusSchema.parse(value)
    },
    reconnectSavedLinux: async (args) => {
      const raw = getRawWindowBroker()
      if (!raw) throw unavailableError()
      return savedLinuxConnectionStatusSchema.parse(await raw.reconnectSavedLinux(args))
    },
    updateSavedLinuxKey: async (args) => {
      const raw = getRawWindowBroker()
      if (!raw) throw unavailableError()
      return savedLinuxConnectionStatusSchema.parse(await raw.updateSavedLinuxKey(args))
    },
    installSavedLinux: async (args) => {
      const raw = getRawWindowBroker()
      if (!raw) throw unavailableError()
      await raw.installSavedLinux(args)
    },
    resumeSavedLinux: async (args) => {
      const raw = getRawWindowBroker()
      if (!raw) throw unavailableError()
      return nativeEnrollmentSchema.parse(await raw.resumeSavedLinux(args))
    },
    disconnectSavedLinux: async (args) => {
      const raw = getRawWindowBroker()
      if (!raw) throw unavailableError()
      await raw.disconnectSavedLinux(args)
    },
    pickBootstrapIdentity: async () => {
      const raw = getRawWindowBroker()
      if (!raw) throw unavailableError()
      return bootstrapIdentitySchema.nullable().parse(await raw.pickBootstrapIdentity())
    },
    discoverLinux: async (args) => {
      const raw = getRawWindowBroker()
      if (!raw) throw unavailableError()
      return discoverySchema.parse(await raw.discoverLinux(args))
    },
    installLinux: async (args) => {
      const raw = getRawWindowBroker()
      if (!raw) throw unavailableError()
      await raw.installLinux(args)
    },
    enrollLinux: async (args) => {
      const raw = getRawWindowBroker()
      if (!raw) throw unavailableError()
      return nativeEnrollmentSchema.parse(await raw.enrollLinux(args))
    },
    isolationStatus: async () => {
      const raw = getRawWindowBroker()
      if (!raw) return FAIL_CLOSED_STATUS
      try {
        return adminIsolationStatusSchema.parse(await raw.isolationStatus())
      } catch {
        return FAIL_CLOSED_STATUS
      }
    },
    sessionStatus: async (tenantId) => {
      const raw = getRawWindowBroker()
      if (!raw) return null
      const value = await raw.sessionStatus(tenantId)
      return value === null || value === undefined ? null : redactedAdminSessionSchema.parse(value)
    },
    clearSession: async (tenantId) => {
      const raw = getRawWindowBroker()
      if (!raw) return
      await raw.clearSession(tenantId)
    },
    probeSshHostKey: async (host, port) => {
      const raw = getRawWindowBroker()
      if (!raw) throw unavailableError()
      return sshHostKeyProbeResultSchema.parse(await raw.probeSshHostKey(host, port))
    },
    trustSshHostKey: async (args) => {
      const raw = getRawWindowBroker()
      if (!raw) throw unavailableError()
      return sshHostKeyProbeResultSchema.parse(await raw.trustSshHostKey(args))
    },
    sshVerifyChallenge: async (args) => {
      const raw = getRawWindowBroker()
      if (!raw) throw unavailableError()
      return sshVerifyChallengeResultSchema.parse(await raw.sshVerifyChallenge(args))
    },
    exchangeAdminSession: async (args) => {
      const raw = getRawWindowBroker()
      if (!raw) throw unavailableError()
      return exchangeAdminSessionResultSchema.parse(await raw.exchangeAdminSession(args))
    },
    privilegedRequest: async (args) => {
      const raw = getRawWindowBroker()
      if (!raw) throw unavailableError()
      return adminBrokerApiResponseSchema.parse(await raw.privilegedRequest(args))
    },
    adminApiRequest: async (args) => {
      const raw = getRawWindowBroker()
      if (!raw) throw unavailableError()
      return adminBrokerApiResponseSchema.parse(await raw.adminApiRequest(args))
    },
    confirmProjectPublication: async (args) => {
      const raw = getRawWindowBroker()
      if (!raw) throw unavailableError()
      return adminBrokerApiResponseSchema.parse(await raw.confirmProjectPublication(args))
    },
    confirmConnectorWrite: async (args) => {
      const raw = getRawWindowBroker()
      if (!raw?.confirmConnectorWrite) throw unavailableError()
      return adminBrokerApiResponseSchema.parse(await raw.confirmConnectorWrite(args))
    },
    confirmProjectSchedule: async (args) => {
      const raw = getRawWindowBroker()
      if (!raw?.confirmProjectSchedule) throw unavailableError()
      return adminBrokerApiResponseSchema.parse(await raw.confirmProjectSchedule(args))
    },
    sshInstall: async (args) => {
      const raw = getRawWindowBroker()
      if (!raw) throw unavailableError()
      return sshInstallResultSchema.parse(await raw.sshInstall(args))
    },
  }
}
