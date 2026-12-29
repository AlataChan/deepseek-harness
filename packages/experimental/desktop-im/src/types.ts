/** Browser-safe desktop IM settings and status types. */

/** Platform selected by the local operator. */
export type ImChannel = 'feishu' | 'dingtalk'

/** Regional brand selector for Feishu (China) or Lark (international). */
export type FeishuDomain = 'feishu' | 'lark'

/** Persisted non-secret routing and execution settings. */
export interface ConnectionConfig {
  appId: string
  tenantId: string
  chatId: string
  senderId: string
  cwd: string
  provider: string
  model: string
  /** Regional brand for Feishu/Lark connections; omitted on disk for default `'feishu'`. */
  domain?: FeishuDomain | undefined
}

/** Platform-derived non-secret authorization identity captured during local guided pairing. */
export interface ImPairingIdentity {
  readonly appId: string
  readonly tenantId: string
  readonly chatId: string
  readonly senderId: string
}

/** In-memory local guided pairing state exposed in redacted channel snapshots. */
export interface ImPairingState {
  readonly attemptId: string
  readonly status: 'listening' | 'matched' | 'expired' | 'cancelled' | 'failed'
  readonly appId: string
  readonly expectedChatId: string | null
  /** Present only while listening for the single-use private-DM challenge. */
  readonly code: string | null
  readonly expiresAt: string
  /** Present only after a verified matching private DM is captured for explicit confirmation. */
  readonly detected: ImPairingIdentity | null
  readonly error: 'startup' | 'shutdown' | null
}

/** Untrusted input accepted to start a temporary local guided pairing attempt. */
export interface BeginPairingInput {
  readonly appId: string
  /** Plain app secret for this attempt, or blank only to reuse the stored secret for the same saved appId. */
  readonly secret: string
  /** Optional private chat ID copied from the platform client to restrict pairing to that exact DM. */
  readonly expectedChatId?: string | undefined
  /** Optional regional brand for Feishu/Lark guided pairing; defaults to `'feishu'`. */
  readonly domain?: FeishuDomain | undefined
}

/** Untrusted input accepted to confirm a matched pairing attempt using server-derived identity. */
export interface ConfirmPairingInput {
  readonly attemptId: string
  readonly cwd: string
  readonly provider: string
  readonly model: string
}

/** Redacted status of an active or staged Feishu/Lark one-scan QR onboarding attempt. */
export interface FeishuQrState {
  readonly attemptId: string
  readonly status: 'polling' | 'activating' | 'awaiting_first_dm' | 'scope_missing' | 'failed' | 'expired' | 'cancelled'
  readonly qrUrl: string | null
  readonly expiresAt: string | null
  readonly domain: FeishuDomain
  readonly appId: string | null
  readonly botName: string | null
  /** Present only when the platform omitted owner open_id and fallback DM pairing needs a one-time code. */
  readonly pairingCode: string | null
  /** Core B1 private-chat scopes still missing and blocking activation. */
  readonly missingScopes: readonly string[]
  /** Additional requested Orca-aligned IM scopes not yet granted (non-blocking for B1 1:1 private chat). */
  readonly ungrantedRequestedScopes: readonly string[]
  /** True when cancellation or network failure happened after a QR URL was shown and mobile Confirm may have created an app. */
  readonly cancelledMayHaveCreatedApp: boolean
  readonly error: 'workspace_permissions' | 'scope_missing' | 'startup' | 'network' | 'rejected' | 'storage' | null
}

/** Untrusted input accepted to begin Feishu/Lark QR onboarding or repair missing scopes on a pending app. */
export interface BeginFeishuQrInput {
  /** Optional local workspace path; omitted uses an isolated 0700 workspace under the desktop IM profile. */
  readonly cwd?: string | undefined
  /** Optional model provider; omitted resolves the user's configured default provider. */
  readonly provider?: string | undefined
  /** Optional model id; omitted resolves the user's configured default model. */
  readonly model?: string | undefined
  readonly appName?: string | undefined
  /** When true, updates a shared workspace directory mode to 0700 after explicit user confirmation. */
  readonly fixWorkspacePermissions?: boolean | undefined
  /** When true, re-authorizes scopes on the staged pending app rather than creating a new app. */
  readonly repairPendingApp?: boolean | undefined
}

/** Optional overrides when retrying activation of a staged pending Feishu/Lark app. */
export interface RetryFeishuPendingInput {
  readonly cwd?: string | undefined
  readonly provider?: string | undefined
  readonly model?: string | undefined
  readonly fixWorkspacePermissions?: boolean | undefined
}

/** Trusted HTTPS addressing for an invitation delivered to a member. */
export interface MemberEndpoint {
  readonly endpointUrl: string
  readonly serverCertSha256: string
  readonly caCertPem?: string | undefined
}

/** Organization directory entry for a shared employee. */
export interface SharedEmployeeSummary {
  readonly employeeId: string
  readonly name: string
  readonly ownerMemberId: string
  readonly revisionId: string
  readonly sourceRevision: number
  readonly updatedAt: string
}

/** Current direct-publish policy and listed employees. */
export interface SharedEmployeeCatalog {
  readonly directPublishEnabled: boolean
  readonly employees: SharedEmployeeSummary[]
}

/** Published employee and its active revision. */
export interface SharedEmployeePublishResult {
  readonly employee: SharedEmployeeSummary
}

/** Member-owned cloud conversation with its immutable employee revision. */
export interface SharedEmployeeChat {
  readonly conversationId: string
  readonly employeeId: string
  readonly revisionId: string
  readonly messages: Array<{ readonly role: 'user' | 'assistant'; readonly text: string }>
}

/** Conversation titles for the authenticated member and requested employee. */
export interface SharedEmployeeChats {
  readonly conversations: Array<{
    readonly conversationId: string
    readonly employeeId: string
    readonly revisionId: string
    readonly title: string
    readonly updatedAt: string
  }>
}

/** Identifiers used to open one private cloud conversation. */
export interface ReadSharedEmployeeChat {
  readonly employeeId: string
  readonly conversationId: string
}

/** Member-authored cloud turn input. */
export interface SendSharedEmployeeMessage {
  readonly employeeId: string
  readonly conversationId?: string | undefined
  readonly requestId: string
  readonly text: string
}

/** Redacted connection status returned over the desktop Remote gateway. */
export interface ImSnapshot {
  channel: ImChannel
  config: ConnectionConfig | null
  enabled: boolean
  secretConfigured: boolean
  phase: 'off' | 'connecting' | 'connected' | 'error'
  error: 'startup' | 'delivery' | 'storage' | 'shutdown' | null
  /** Present only when an in-memory local guided pairing attempt is active or settled. */
  pairing?: ImPairingState | undefined
  /** True once the active runtime has admitted at least one authorized owner private message. */
  inboundVerified?: boolean | undefined
  /** Present on the Feishu channel while a QR onboarding flow or staged pending app exists. */
  feishuQr?: FeishuQrState | undefined
}
