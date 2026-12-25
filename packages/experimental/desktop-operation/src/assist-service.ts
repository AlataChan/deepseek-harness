/**
 * Host Service Provider for Octopus Desktop Assistance inside the sealed single-task worker.
 * Owns launch-ticket consumption, live task state machine, grant generation & observation permits,
 * closed mode-scoped tool surface (`observe_app`, `point_to_control`, `propose_edit`),
 * pre-dispatch HTTP enforcement, managed file-only credentials, masked image attachment lifecycle,
 * and read-only cold history policy evaluation.
 * @module @deepseek-ai/dsh-experimental-desktop-operation/assist-service
 */

import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import type { AnonymousUserId } from '@deepseek-ai/dsh-anonymous-user-id'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import LocalCredentialProvider from '@deepseek-ai/dsh-credentials-local'
import type { SessionHeader } from '@deepseek-ai/dsh-session'
import type { ReadOnlyHistoryPolicy } from '@deepseek-ai/dsh-agent-preset-registry'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { DeepSeekPreDispatchRequest } from '@deepseek-ai/dsh-llm-deepseek'
import { createLaunchEnvironmentSnapshot, DSH_LAUNCH_ENVIRONMENT_KEY } from '@deepseek-ai/dsh-launch-environment'
import {
  ASSIST_APPROVED_MODEL_ID,
  ASSIST_APPROVED_PROVIDER_ID,
  deriveVerifiedRoute,
  resolveAssistPolicyConfig,
  type DesktopAssistPolicyConfig,
  type UiActionAllowlistEntry,
  type VerifiedAssistRoute,
} from './assist-config.ts'
import { parseStrictPngBase64 } from './assist-masked-attachments.ts'
import {
  type AssistActionPhase,
  type AssistActionsWriter,
  type AssistTaskRecord,
  type AssistUiActionType,
} from './assist-actions-store.ts'

/** Reserved unlisted preset identity for sealed desktop assistance runs. */
export const DESKTOP_ASSIST_PRESET_ID = 'desktop-assist'

/** Fixed tool identifiers admitted by desktop assistance. */
export const DESKTOP_ASSIST_TOOL_NAMES = {
  observe: 'observe_app',
  point: 'point_to_control',
  edit: 'propose_edit',
  uiAction: 'perform_ui_action',
} as const

/** Shared Host/helper lifecycle states for one assistance task. */
export type DesktopAssistState =
  | 'starting'
  | 'awaiting-confirmation'
  | 'active'
  | 'delivering'
  | 'verifying'
  | 'paused'
  | 'stopping'
  | 'unresolved'
  | 'terminated'

/** One-use unpredictable launch ticket issued by the signed native helper after Start. */
export interface AssistLaunchTicket {
  readonly ticketId: string
  readonly issuedAtMs: number
  readonly taskText: string
  readonly taskTextDigest: string
  readonly targetPid: number
  readonly targetStartTimeMs?: number
  readonly targetBundleId: string
  readonly targetSigningTeam: string
  readonly targetVersion: string
  readonly appDisplayName: string
  readonly mode: 'guide' | 'edit'
  readonly imagePolicy: 'masked' | 'text-only'
  readonly route: VerifiedAssistRoute
  readonly allowedDocuments?: readonly string[]
  readonly observerHealthy: boolean
  readonly channelAuthDigest: string
}

function hasDotPathSegments(path: string): boolean {
  for (const seg of path.split('/')) {
    if (seg === '.' || seg === '..') return true
  }
  return false
}

/**
 * Canonicalize an unambiguous local document identity (`file://` URL with empty/localhost authority
 * or absolute POSIX path) to a standardized `file://` URL. Rejects `.` / `..` parent traversal
 * segments BEFORE URL parsing or lexical normalization so symlink parent aliases (e.g. `jump/../a`)
 * can never collapse onto an unrelated authorized document. Preserves leading/trailing whitespace
 * in path bytes so distinct filenames (`fixtureA` vs `fixtureA `) never collide, and rejects empty
 * strings, NUL bytes, remote `file://` hosts, query/fragment/credential components, bare basenames,
 * window titles, and relative paths.
 * @param raw - candidate document identifier from AX or launch scope.
 * @returns canonical `file://` URI string, or `undefined` when ambiguous or invalid.
 */
export function canonicalizeDocumentScopeIdentity(raw: string): string | undefined {
  if (raw.length === 0 || raw.includes('\0')) return undefined
  if (/^octopus-app:\/\/[1-9]\d{0,9}$/.test(raw) || /^octopus-window:\/\/[1-9]\d{0,9}\/[1-9]\d{0,9}$/.test(raw)) {
    return raw
  }
  let fsPath: string
  if (raw.startsWith('file://')) {
    /* Reject unencoded leading/trailing whitespace, ANY ASCII control char (tabs/CR/LF/NUL/DEL),
       backslashes, and raw query/fragment delimiters (including empty `?` or `#`) BEFORE WHATWG
       URL() strips or normalizes them so TS and native Objective-C stay 100% identical! */
    if (raw.charCodeAt(0) <= 0x20 || raw.charCodeAt(raw.length - 1) <= 0x20) return undefined
    for (let i = 0; i < raw.length; i += 1) {
      const code = raw.charCodeAt(i)
      if (code < 0x20 || code === 0x7f || code === 0x5c || code === 0x3f || code === 0x23) {
        return undefined
      }
    }
    /* Inspect raw URI path BEFORE WHATWG URL() can lexically collapse `..` or percent-encoded dots/slashes/controls! */
    const afterScheme = raw.slice(7)
    const slashIdx = afterScheme.indexOf('/')
    if (slashIdx === -1) return undefined
    const rawPathPart = afterScheme.slice(slashIdx)
    if (/%2e|%2f|%5c|%00|%09|%0a|%0d/i.test(rawPathPart) || hasDotPathSegments(rawPathPart)) return undefined
    try {
      const parsed = new URL(raw)
      if (parsed.hostname !== '' && parsed.hostname.toLowerCase() !== 'localhost') {
        /* Reject remote file:// authority (e.g. file://remote-host/tmp/a). */
        return undefined
      }
      fsPath = fileURLToPath(parsed)
    } catch {
      return undefined
    }
  } else if (raw.startsWith('/')) {
    if (hasDotPathSegments(raw)) return undefined
    fsPath = raw
  } else {
    /* Bare basename, window title, or non-file scheme is never a unique document identity. */
    return undefined
  }
  const kept = fsPath.split('/').filter(seg => seg.length > 0)
  const normalized = kept.length === 0 ? '/' : `/${kept.join('/')}`
  let canonicalPath = normalized
  try {
    canonicalPath = realpathSync(normalized)
  } catch {
    if (normalized.startsWith('/tmp/') || normalized === '/tmp'
      || normalized.startsWith('/var/') || normalized === '/var') {
      canonicalPath = `/private${normalized}`
    }
  }
  return pathToFileURL(canonicalPath).href
}

/** Sanitized control summary exposed to the model (zero raw field values or coordinates). */
export interface SanitizedControlSummary {
  readonly controlRef: string
  readonly windowRef: string
  readonly role: string
  readonly staticLabel: string
  readonly enabled: boolean
  readonly focused: boolean
  readonly editable: boolean
  readonly isEmpty: boolean
  readonly checked?: boolean | 'mixed'
  readonly selected?: boolean
  readonly expanded?: boolean
  readonly uiActionQualified?: boolean
}

/** Sanitized per-window observation summary sent to the model. */
export interface SanitizedWindowObservation {
  readonly observationId: string
  readonly windowRef: string
  readonly documentRef: string
  readonly targetRevision: number
  readonly digest: string
  readonly controls: readonly SanitizedControlSummary[]
}

/** Helper-local raw control returned across the private helper-worker socket. */
export interface HelperControlRecord {
  readonly windowIndex: number
  readonly role: string
  readonly identifier: string
  readonly staticLabel: string
  readonly enabled: boolean
  readonly focused: boolean
  readonly editable: boolean
  readonly isEmpty: boolean
  readonly checked?: boolean | 'mixed'
  readonly selected?: boolean
  readonly expanded?: boolean
  readonly insideTabGroup?: boolean
  readonly localValueSha256?: string
  readonly elementToken?: string
  readonly editRevision?: string
}

/** Helper-local window snapshot returned by `observe_app` over the private socket. */
export interface HelperWindowRecord {
  readonly windowIndex: number
  readonly title: string
  readonly document: string
  readonly controls: readonly HelperControlRecord[]
}

/** Result of one helper edit execution returned over the private socket. */
export interface HelperEditExecutionResult {
  readonly outcome:
    | 'refused-before-submission'
    | 'refused-focused'
    | 'refused-quiet-period'
    | 'refused-value-changed'
    | 'refused-revoked'
    | 'verified'
    | 'readback-mismatch'
    | 'readback-timeout'
    | 'revoked-after-submission'
    | 'ax-error'
  readonly detail: string
}

/** Result of one helper guarded UI control action returned over the private socket. */
export interface HelperUiActionExecutionResult {
  readonly outcome:
    | 'refused-before-submission'
    | 'refused-requires-user-click'
    | 'refused-quiet-period'
    | 'refused-precondition'
    | 'refused-revoked'
    | 'verified'
    | 'verify-timeout'
    | 'revoked-after-submission'
    | 'ax-error'
  readonly detail: string
}

/** Narrowing crop limits forwarded in authenticated `observe_app` requests when masked images are enabled. */
export interface HelperObserveImageLimits {
  readonly maxCropBytes: number
  readonly maxCropPixels: number
}

/** Optional masked-view PNG candidate bound to one window and observation sequence in `observe_app`. */
export interface HelperMaskedViewCandidate {
  readonly windowIndex: number
  readonly revocationSeq: number
  readonly width: number
  readonly height: number
  readonly pngBase64: string
}

/** Committed masked attachment awaiting session-log append and durable flush confirmation. */
export interface PendingMaskedViewPublication {
  readonly ref: ImageAttachmentRef
  readonly normalizedBase64: string
  readonly windowRef: string
  readonly targetRevision: number
  readonly revocationSeq: number
  readonly generation: number
  readonly createdNewObject?: boolean
}

/** Session-logged, flush-verified masked attachment authorized for model dispatch. */
export interface AuthorizedMaskedImageRecord {
  readonly ref: ImageAttachmentRef
  readonly base64: string
  readonly windowRef: string
  readonly targetRevision: number
  readonly revocationSeq: number
}

/** Narrow bridge to the signed native helper over the authenticated socketpair. */
export interface AssistHelperBridge {
  observeApp(
    targetPid: number,
    options?: { readonly imageLimits?: HelperObserveImageLimits },
  ): Promise<{
    readonly ok: boolean
    readonly revocationSeq: number
    readonly secureReadsAttempted: number
    readonly windows: readonly HelperWindowRecord[]
    readonly maskedView?: HelperMaskedViewCandidate
    readonly error?: string
  }>
  pointToControl(input: {
    readonly windowIndex: number
    readonly controlIdentifier: string
    readonly controlTitle: string
    readonly label: string
    readonly instruction?: string
    readonly staticLabel?: string
    readonly speakText?: string
  }): Promise<{ readonly ok: boolean; readonly fallbackToText: boolean; readonly detail: string }>
  proposeEdit(input: {
    readonly targetPid: number
    readonly windowIndex: number
    readonly expectedWindowTitle: string
    readonly expectedDocument: string
    readonly controlIdentifier: string
    readonly controlTitle: string
    readonly controlRole?: string
    readonly elementToken?: string
    readonly expectedEditRevision?: string
    readonly expectedPrevSha256: string
    readonly newValue: string
    readonly expectedRevocationSeq: number
  }): Promise<HelperEditExecutionResult>
  performUiAction?(input: {
    readonly targetPid: number
    readonly windowIndex: number
    readonly expectedWindowTitle: string
    readonly expectedDocument: string
    readonly controlIdentifier: string
    readonly controlTitle: string
    readonly controlRole: string
    readonly elementToken?: string
    readonly action: AssistUiActionType
    readonly desiredChecked?: boolean
    readonly expectedRevocationSeq: number
  }): Promise<HelperUiActionExecutionResult>
  notifyTurnCompleted?(input: {
    readonly sessionId: string
    readonly turnSeq: number
    readonly outcome: 'completed' | 'error'
    readonly verifiedEdits: number
    readonly verifiedActions: number
    readonly summary: string
    readonly speakText: string
  }, timeoutMs?: number): Promise<void>
  notifyTurnSettled?(input: {
    readonly sessionId: string
    readonly turnSeq: number
    readonly settledState: 'paused' | 'unresolved'
    readonly settledReason: 'clean' | 'uncertain_ui_action' | 'unresolved'
  }, timeoutMs?: number): Promise<void>
}

/**
 * Sanitize and bound text spoken aloud by native macOS `AVSpeechSynthesizer` (`<= 160` chars,
 * control characters stripped, collapsed single-line whitespace).
 * @param raw - candidate guidance or summary text.
 * @returns bounded plain spoken text.
 */
export function sanitizeAssistSpeakText(raw: string): string {
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return cleaned.length <= 160 ? cleaned : cleaned.slice(0, 160).trim()
}

/** Schema-valid finalized result returned by `propose_edit.execute()` including on cancellation. */
export interface ProposeEditToolResult {
  readonly actionId: string
  readonly status: AssistActionPhase
  readonly render: string
  readonly presentationMeta: {
    readonly actionId: string
    readonly status: AssistActionPhase
    readonly fieldLabel: string
    readonly windowRef: string
    readonly recoveryEligible: boolean
  }
  readonly value?: { readonly verifiedCount: number }
}

/** Minimal attachment store seam for automatic masked image persistence and verified LocalAttachmentStore publication. */
export interface AssistAttachmentPort {
  saveMaskedPng?(bytes: Buffer, meta: { readonly sessionId: string; readonly observationId: string }): Promise<string>
  deleteAttachment?(attachmentId: string): Promise<void>
  publishVerifiedMaskedPng?(input: {
    readonly sessionId: string
    readonly observationId: string
    readonly windowRef: string
    readonly targetRevision: number
    readonly revocationSeq: number
    readonly pngBytes: Buffer
    readonly width: number
    readonly height: number
    readonly maxCropPixels: number
    readonly maxCropBytes: number
    readonly existingInlineImageCount: number
    readonly existingInlineBase64Bytes: number
    readonly isStillActive: () => boolean
    readonly onPublishedNew?: (attachmentId: string) => void
  }): Promise<
    | {
      readonly status: 'committed'
      readonly ref: ImageAttachmentRef
      readonly normalizedBase64: string
      readonly createdNewObject?: boolean | undefined
    }
    | { readonly status: 'rejected'; readonly reason: string }
  >
}

interface LocalControlBinding {
  readonly controlRef: string
  readonly windowRef: string
  readonly windowTitle: string
  readonly documentId: string
  readonly windowIndex: number
  readonly targetRevision: number
  readonly role: string
  readonly identifier: string
  readonly staticLabel: string
  readonly localValueSha256: string
  readonly elementToken?: string
  readonly editRevision?: string
  readonly editable: boolean
  readonly checked?: boolean | 'mixed'
  readonly selected?: boolean
  readonly expanded?: boolean
  readonly insideTabGroup?: boolean
}

const DENYLIST_OUTBOUND_EN = /\b(?:send|submit|post|publish|share|reply all)\b/i
const DENYLIST_OUTBOUND_ZH = /(?:发送|提交|发布|分享|全部回复)/
const DENYLIST_DESTRUCTIVE_EN = /\b(?:delete|remove|trash|erase|format|empty|clear all|overwrite)\b/i
const DENYLIST_DESTRUCTIVE_ZH = /(?:删除|移除|移到废纸篓|抹掉|清空|覆盖)/
const DENYLIST_FINANCIAL_AUTH_EN = /\b(?:pay|buy|purchase|checkout|confirm order|authorize|grant|install|uninstall|quit)\b/i
const DENYLIST_FINANCIAL_AUTH_ZH = /(?:支付|购买|结账|授权|安装|退出)/

/**
 * Defense-in-depth deterministic high-impact control firewall evaluated independently by both
 * `assist-service.ts` (before persistence) and native `assist_ax.m` (before AX execution).
 * Always overrides positive allowlist rules and forces `requires-user-click`.
 * @param input - observed control role, subrole, identifier, static label, and sheet flag.
 * @returns denylist match decision and matched category.
 */
export function isHighImpactDenylistedUiControl(input: {
  readonly role: string
  readonly subrole?: string
  readonly identifier: string
  readonly staticLabel: string
  readonly inSheet?: boolean
}): { readonly denylisted: boolean; readonly category?: string } {
  if (
    input.inSheet === true
    || input.role === 'AXPopUpButton'
    || input.role === 'AXMenuButton'
    || input.role === 'AXSheet'
    || input.role === 'AXSystemDialog'
    || input.subrole === 'AXSystemDialog'
  ) {
    return { denylisted: true, category: 'system-modal-or-menu' }
  }
  const fields = [input.identifier, input.staticLabel]
  for (const text of fields) {
    if (text.length === 0) continue
    if (DENYLIST_OUTBOUND_EN.test(text) || DENYLIST_OUTBOUND_ZH.test(text)) {
      return { denylisted: true, category: 'outbound-send-publish' }
    }
    if (DENYLIST_DESTRUCTIVE_EN.test(text) || DENYLIST_DESTRUCTIVE_ZH.test(text)) {
      return { denylisted: true, category: 'destructive-mutation' }
    }
    if (DENYLIST_FINANCIAL_AUTH_EN.test(text) || DENYLIST_FINANCIAL_AUTH_ZH.test(text)) {
      return { denylisted: true, category: 'financial-auth-lifecycle' }
    }
  }
  return { denylisted: false }
}

/**
 * Evaluate fail-closed positive qualification of one observed control against `uiActionAllowlist`.
 * Never accepts wildcards; requires a concrete `controlIdentifier` on rows and tabs.
 * @param allowlist - validated sealed `uiActionAllowlist` rules.
 * @param target - verified target application identity.
 * @param action - requested UI action verb.
 * @param control - observed control role, identifier, static label, and tab-group flag.
 * @returns matching {@link UiActionAllowlistEntry} or `undefined`.
 */
export function matchUiActionAllowlistRule(
  allowlist: readonly UiActionAllowlistEntry[],
  target: {
    readonly bundleId: string
    readonly signingTeam: string
    readonly version: string
  },
  action: AssistUiActionType,
  control: {
    readonly role: string
    readonly identifier: string
    readonly staticLabel: string
    readonly insideTabGroup?: boolean
  },
): UiActionAllowlistEntry | undefined {
  const isRowOrTab = control.role === 'AXRow'
    || control.role === 'AXOutlineRow'
    || control.role === 'AXTab'
    || control.insideTabGroup === true
  for (const rule of allowlist) {
    if (rule.bundleId !== target.bundleId || rule.signingTeam !== target.signingTeam) continue
    if (compareDottedVersions(target.version, rule.minVersion) < 0) continue
    if (compareDottedVersions(target.version, rule.maxVersion) > 0) continue
    if (rule.action !== action) continue
    const roleMatches = rule.controlRole === control.role
      || (control.insideTabGroup === true && rule.controlRole === 'AXTabGroup'
        && (control.role === 'AXRadioButton' || control.role === 'AXButton' || control.role === 'AXTab'))
    if (!roleMatches) continue

    const reqId = rule.match.controlIdentifier?.trim() ?? ''
    const exactLabels = rule.match.exactStaticLabels ?? []
    if (isRowOrTab) {
      if (reqId.length === 0 || reqId === '*' || reqId !== control.identifier) continue
      return rule
    }
    if (reqId.length > 0) {
      if (reqId === '*' || reqId !== control.identifier) continue
      if (exactLabels.length > 0 && !exactLabels.includes(control.staticLabel)) continue
      return rule
    }
    if (exactLabels.length > 0 && control.staticLabel.length > 0 && exactLabels.includes(control.staticLabel)) {
      return rule
    }
  }
  return undefined
}

const ANONYMOUS_USER_ID_FILE = '.anonymous-user-id'
const ANONYMOUS_USER_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Read an existing valid anonymous user ID strictly from `$DSH_HOME/.anonymous-user-id`
 * without creating, writing, or mutating the file. Fails closed when absent or invalid.
 * @param dshHome - absolute `$DSH_HOME` directory.
 * @returns existing valid {@link AnonymousUserId}.
 */
export function readAssistAnonymousUserId(dshHome: string): AnonymousUserId {
  const idPath = join(dshHome, ANONYMOUS_USER_ID_FILE)
  let raw: string
  try {
    raw = readFileSync(idPath, 'utf8')
  } catch (error: unknown) {
    throw new Error(`desktop-assist: existing '${ANONYMOUS_USER_ID_FILE}' is missing or unreadable: ${String(error)}`)
  }
  const trimmed = raw.trim()
  if (!ANONYMOUS_USER_ID_RE.test(trimmed)) {
    throw new Error(`desktop-assist: '${ANONYMOUS_USER_ID_FILE}' does not contain a valid UUID`)
  }
  return trimmed as AnonymousUserId
}

const ALLOWED_REQUEST_HEADERS = new Set([
  'user-agent',
  'content-type',
  'accept',
  'anthropic-version',
  'x-api-key',
  'x-deepseek-harness-user-id',
  'x-deepseek-harness-session-id',
])

const FORBIDDEN_REQUEST_HEADERS = new Set([
  'anthropic-beta',
  'x-deepseek-harness-compact',
])

const NATIVE_OBSERVATION_REVOCATION_ERRORS = new Set([
  'revoked_during_observation',
  'revoked_or_paused',
])

/**
 * Load the approved managed API key strictly from `$DSH_HOME/.credentials.yaml` (`source: 'file'`),
 * creating a fresh empty launch environment snapshot under `DSH_LAUNCH_ENVIRONMENT_KEY`,
 * skipping `loadLayeredEnv`, and refusing ambient process/env/.env fallbacks.
 * @param dshHome - absolute `$DSH_HOME` directory.
 * @param approvedCredentialRef - non-secret approved credential reference from sealed route.
 * @returns managed key string and isolated empty launch environment snapshot.
 */
export async function loadAssistManagedCredential(
  dshHome: string,
  approvedCredentialRef: string,
): Promise<{
  readonly apiKey: string
  readonly source: 'file'
  readonly launchEnvKey: string
  readonly launchEnvSnapshot: ReturnType<typeof createLaunchEnvironmentSnapshot>
}> {
  const ref = credentialRef(approvedCredentialRef)
  const launchEnvSnapshot = createLaunchEnvironmentSnapshot([])
  const credFile = join(dshHome, '.credentials.yaml')
  const ctx = new Context()
  ctx.provide(DSH_LAUNCH_ENVIRONMENT_KEY, launchEnvSnapshot)
  try {
    await ctx.plugin(LocalCredentialProvider, {
      path: credFile,
      watch: false,
    })
    const resolved = await ctx.credentials.resolve(ref)
    if (resolved === undefined || resolved.source !== 'file' || resolved.value.trim() === '') {
      throw new Error(
        `desktop-assist: approved credentialRef '${approvedCredentialRef}' is missing or empty in managed '${credFile}' (source: 'file' required)`,
      )
    }
    return {
      apiKey: resolved.value.trim(),
      source: 'file',
      launchEnvKey: DSH_LAUNCH_ENVIRONMENT_KEY,
      launchEnvSnapshot,
    }
  } finally {
    await ctx.fiber.dispose()
  }
}

/**
 * Create the read-only cold history policy registered with `AgentPresetRegistry`.
 * Reserves `header.agentPreset === 'desktop-assist'` for unseeded top-level sessions with
 * `header.cwd === undefined`, no parent or subagent origin, a matching local task row,
 * and confirmed teardown; rejects inconsistent reserved records even if `cwd` is present.
 * @param readTaskRow - synchronous lookup returning the latest committed task row for `sessionId`.
 * @returns {@link ReadOnlyHistoryPolicy}.
 */
export function createAssistReadOnlyHistoryPolicy(
  readTaskRow: (sessionId: string) => AssistTaskRecord | undefined,
): ReadOnlyHistoryPolicy {
  return {
    evaluateHeader(header: SessionHeader) {
      if (header.agentPreset !== DESKTOP_ASSIST_PRESET_ID) {
        return { visible: false, readOnly: true }
      }
      if (header.cwd !== undefined || header.isSeeded || header.parentSession !== undefined || header.origin !== undefined) {
        return { visible: false, readOnly: true }
      }
      const task = readTaskRow(String(header.id))
      if (task === undefined || task.sessionId !== String(header.id) || !task.teardownConfirmed) {
        return { visible: false, readOnly: true }
      }
      return {
        visible: true,
        readOnly: true,
        displayTitle: task.appDisplayName,
      }
    },
  }
}

/**
 * Sealed-worker Host Service Provider owning live task authority, grant generation,
 * single-use observation permits, mode-restricted tools, durable action writes, and
 * pre-dispatch HTTP authorization.
 */
export class DesktopAssistRuntime {
  private readonly policy: DesktopAssistPolicyConfig
  private readonly consumedTickets = new Set<string>()
  private state: DesktopAssistState = 'starting'
  private owningAgentId: string | undefined
  private owningSessionId: string | undefined
  private activeTicket: AssistLaunchTicket | undefined
  private verifiedRoute: VerifiedAssistRoute | undefined
  private grantGeneration = 0
  private transitionSeq = 0
  private helperRevocationSeq = 1
  private lastPausedRevocationSeq = 0
  private observationPermitGeneration: number | undefined
  private observationPermitUsed = true
  private preDispatchGuardBound = false
  private awaitingModelDeliveryAfterEdit = false
  private verifiedEditCount = 0
  private verifiedUiActionCount = 0
  private uncertainUiActionLatch: { readonly turnSeq: number; readonly controlFingerprint: string } | undefined
  private inFlightToolCall = false
  private inFlightMutationCount = 0
  private readonly mutationDrainWaiters: Array<() => void> = []
  private activeTurnSeq = 1
  private activeInstructionText = ''
  private drainingTurnSeq: number | undefined
  private awaitingFollowup = false
  private pendingTeardownConfirmation = false
  private readonly windowRevisions = new Map<number, number>()
  private readonly controlBindings = new Map<string, LocalControlBinding>()
  private readonly loggedAttachments = new Set<string>()
  private readonly loggedImageBase64s = new Set<string>()
  private readonly authorizedImages = new Map<string, AuthorizedMaskedImageRecord>()
  private readonly durableLoggedImages = new Map<string, AuthorizedMaskedImageRecord>()
  private readonly loggedImageVariants = new Set<string>()
  private readonly orphanAttachmentIds = new Set<string>()
  private observedGrantGeneration: number | undefined
  private committedInlineImageCount = 0
  private committedInlineBase64Bytes = 0
  private readonly nowMs: () => number
  private revocationController = new AbortController()

  constructor(
    policyInput: Partial<DesktopAssistPolicyConfig>,
    private readonly helper: AssistHelperBridge,
    private readonly writer: AssistActionsWriter,
    private readonly attachments?: AssistAttachmentPort,
    nowMs: () => number = () => Date.now(),
  ) {
    this.policy = resolveAssistPolicyConfig(policyInput)
    this.nowMs = nowMs
  }

  /**
   * Current shared lifecycle state.
   * @returns current {@link DesktopAssistState}.
   */
  getState(): DesktopAssistState { return this.state }

  /**
   * Last revocation sequence number observed from the helper.
   * @returns monotonic revocation sequence counter.
   */
  getLastObservedRevocationSeq(): number { return this.helperRevocationSeq }

  /** Mark that the latest logged observation has been delivered to a model request step. */
  markModelStepDispatched(): void { this.awaitingModelDeliveryAfterEdit = false }

  /**
   * Current grant generation (increments on start, takeover, pause, stop, ownership loss, resume).
   * @returns monotonic grant generation number.
   */
  getGrantGeneration(): number { return this.grantGeneration }

  /**
   * Current transition sequence counter.
   * @returns monotonic state transition counter.
   */
  getTransitionSeq(): number { return this.transitionSeq }

  /**
   * AbortSignal aborted synchronously on every pause, takeover, ownership loss, or termination.
   * @returns active revocation {@link AbortSignal}.
   */
  getRevocationSignal(): AbortSignal { return this.revocationController.signal }

  /**
   * Current active turn sequence number (starts at `1` for the initial task).
   * @returns monotonic turn sequence number.
   */
  getActiveTurnSeq(): number { return this.activeTurnSeq }

  /**
   * Current active instruction text (Turn 1 `ticket.taskText` or the latest accepted follow-up text).
   * @returns active user instruction text.
   */
  getActiveInstructionText(): string { return this.activeInstructionText }

  /**
   * Count of durably verified guarded UI actions completed in this session.
   * @returns non-negative verified UI action count.
   */
  getVerifiedUiActionCount(): number { return this.verifiedUiActionCount }

  /**
   * Current code-enforced anti-replay latch after an uncertain post-submission UI action.
   * @returns active latch record or `undefined`.
   */
  getUncertainUiActionLatch(): { readonly turnSeq: number; readonly controlFingerprint: string } | undefined {
    return this.uncertainUiActionLatch
  }

  /**
   * Count of currently running AX mutation tool calls awaiting native readback and durable phase commit.
   * @returns non-negative in-flight mutation count.
   */
  getInFlightMutationCount(): number { return this.inFlightMutationCount }

  /**
   * Whether the active turn is draining for push-to-talk barge-in without revoking an in-flight mutation.
   * @returns `true` while a turn drain is active.
   */
  isTurnDraining(): boolean { return this.drainingTurnSeq !== undefined }

  /**
   * Whether the paired session finished a turn under `multiTurnEnabled` and is waiting for a follow-up.
   * @returns `true` when in `awaiting_followup`.
   */
  isAwaitingFollowup(): boolean { return this.awaitingFollowup }

  /** Mark the session as waiting for the next multi-turn follow-up without granting an observation permit. */
  markAwaitingFollowup(): void {
    this.awaitingFollowup = true
    this.observationPermitUsed = true
  }

  private flushMutationDrainWaiters(): void {
    if (this.mutationDrainWaiters.length === 0) return
    const waiters = this.mutationDrainWaiters.splice(0, this.mutationDrainWaiters.length)
    for (const notify of waiters) {
      notify()
    }
  }

  /**
   * Begin a non-revoking push-to-talk barge-in drain for the active turn. Blocks not-yet-started
   * tool calls immediately without aborting `revocationController` or advancing `grantGeneration`
   * so any running mutation completes readback and durable commit cleanly before the worker cancels
   * the turn.
   * @param turnSeq - turn sequence being interrupted.
   * @returns whether the worker can cancel immediately or must await `waitForMutationDrain`.
   */
  beginBargeInDrain(turnSeq: number): {
    readonly immediateCancel: boolean
    readonly waitForMutationDrain?: Promise<void>
  } {
    if (this.state !== 'active' && this.state !== 'delivering' && this.state !== 'verifying') {
      return { immediateCancel: true }
    }
    if (!Number.isSafeInteger(turnSeq) || turnSeq < this.activeTurnSeq) {
      return { immediateCancel: false }
    }
    this.drainingTurnSeq = turnSeq
    this.observationPermitUsed = true
    this.awaitingFollowup = false
    if (this.inFlightMutationCount === 0) {
      return { immediateCancel: true }
    }
    const waitForMutationDrain = new Promise<void>((resolveWait) => {
      this.mutationDrainWaiters.push(resolveWait)
    })
    return { immediateCancel: false, waitForMutationDrain }
  }

  /**
   * Clear the barge-in drain flag after the drained turn settles out of `AgentLoop`.
   * @param turnSeq - turn sequence that finished settling.
   */
  finishBargeInDrain(turnSeq: number): void {
    if (this.drainingTurnSeq === turnSeq) {
      this.drainingTurnSeq = undefined
    }
  }

  /**
   * Validate and accept a hardware-attributed follow-up turn under the existing paired app grant,
   * updating `activeInstructionText`, `activeTurnSeq`, and granting one fresh observation permit.
   * @param input - validated follow-up turn payload from the native helper.
   * @returns acceptance status and refusal reason when rejected fail-closed.
   */
  acceptFollowupTurn(input: {
    readonly turnSeq: number
    readonly supersedesTurnSeq?: number
    readonly text: string
    readonly inputModality: 'voice' | 'bar-text'
    readonly expectedRevocationSeq: number
    readonly resumeFromPaused: boolean
  }): { readonly ok: boolean; readonly reason?: string } {
    if (!this.policy.multiTurnEnabled) {
      return { ok: false, reason: 'multi_turn_disabled' }
    }
    if (this.state === 'terminated' || this.state === 'stopping' || this.state === 'unresolved') {
      return { ok: false, reason: 'session_terminal' }
    }
    if (this.drainingTurnSeq !== undefined) {
      return { ok: false, reason: 'turn_still_draining' }
    }
    if (!Number.isSafeInteger(input.turnSeq) || input.turnSeq <= this.activeTurnSeq) {
      return { ok: false, reason: 'stale_turn_seq' }
    }
    if (!Number.isSafeInteger(input.expectedRevocationSeq) || input.expectedRevocationSeq < this.helperRevocationSeq) {
      return { ok: false, reason: 'stale_revocation_seq' }
    }
    const trimmed = input.text.trim()
    if (trimmed.length === 0) {
      return { ok: false, reason: 'empty_text' }
    }
    if (this.state === 'paused') {
      if (!input.resumeFromPaused) {
        return { ok: false, reason: 'paused_without_resume' }
      }
      if (this.uncertainUiActionLatch !== undefined && input.turnSeq > this.uncertainUiActionLatch.turnSeq) {
        this.uncertainUiActionLatch = undefined
      }
      this.resumeFromNative(input.expectedRevocationSeq)
    } else {
      this.helperRevocationSeq = Math.max(this.helperRevocationSeq, input.expectedRevocationSeq)
      this.grantGeneration += 1
      this.revocationController = new AbortController()
      this.issueObservationPermit()
    }
    this.activeTurnSeq = input.turnSeq
    this.activeInstructionText = trimmed
    this.awaitingFollowup = false
    this.awaitingModelDeliveryAfterEdit = false
    this.controlBindings.clear()
    return { ok: true }
  }

  /**
   * Fixed tool names admitted for the currently bound mode.
   * @returns readonly list of admitted tool names.
   */
  admittedToolNames(): readonly string[] {
    if (this.activeTicket === undefined) return []
    if (this.activeTicket.mode !== 'edit') {
      return [DESKTOP_ASSIST_TOOL_NAMES.observe, DESKTOP_ASSIST_TOOL_NAMES.point]
    }
    return this.policy.uiActionsEnabled
      ? [
        DESKTOP_ASSIST_TOOL_NAMES.observe,
        DESKTOP_ASSIST_TOOL_NAMES.point,
        DESKTOP_ASSIST_TOOL_NAMES.edit,
        DESKTOP_ASSIST_TOOL_NAMES.uiAction,
      ]
      : [DESKTOP_ASSIST_TOOL_NAMES.observe, DESKTOP_ASSIST_TOOL_NAMES.point, DESKTOP_ASSIST_TOOL_NAMES.edit]
  }

  /**
   * Consume a one-use launch ticket inside unpublished Agent setup, verify TTL, mode policy,
   * and exact independent route + canonical digest match, and bind the grant to `agentId`.
   * @param ticket - one-use ticket issued by the signed native helper after Start.
   * @param agentId - unpublished Agent identity receiving exclusive ownership.
   * @param sessionId - fresh reserved session identity.
   * @returns synchronous publication commit verifier (`commit()`).
   */
  consumeTicketForAgentSetup(
    ticket: AssistLaunchTicket,
    agentId: string,
    sessionId: string,
  ): { commit(): void } {
    if (this.consumedTickets.has(ticket.ticketId)) {
      throw new Error('desktop-assist: launch ticket has already been consumed')
    }
    if (this.nowMs() - ticket.issuedAtMs > this.policy.launchTicketTtlMs) {
      throw new Error('desktop-assist: launch ticket expired before Agent setup')
    }
    if (ticket.mode === 'guide' && !this.policy.guideEnabled) {
      throw new Error('desktop-assist: guide mode is disabled by sealed policy')
    }
    if (ticket.mode === 'edit' && !this.policy.editEnabled) {
      throw new Error('desktop-assist: edit mode is disabled by sealed policy')
    }
    if (ticket.mode === 'edit' && !ticket.observerHealthy) {
      throw new Error('desktop-assist: Do it for me requires healthy Input Monitoring observer')
    }

    const expectedTaskDigest = createHash('sha256').update(ticket.taskText, 'utf8').digest('hex')
    if (ticket.taskTextDigest !== expectedTaskDigest) {
      throw new Error('desktop-assist: launch ticket taskTextDigest mismatch')
    }

    const derived = deriveVerifiedRoute(this.policy, {
      providerId: ticket.route.providerId,
      modelId: ticket.route.modelId,
      preferTextOnly: ticket.imagePolicy === 'text-only',
    })
    const expected = derived.route
    const ticketRoute: {
      readonly providerId: string
      readonly modelId: string
      readonly canonicalEndpointUrl: string
      readonly adapterId: string
      readonly credentialRef: string
      readonly routeDigest: string
    } = ticket.route
    if (
      ticketRoute.providerId !== expected.providerId
      || ticketRoute.modelId !== expected.modelId
      || ticketRoute.canonicalEndpointUrl !== expected.canonicalEndpointUrl
      || ticketRoute.adapterId !== expected.adapterId
      || ticketRoute.credentialRef !== expected.credentialRef
      || ticketRoute.routeDigest !== expected.routeDigest
    ) {
      throw new Error('desktop-assist: launch ticket route does not match worker-verified canonical route and digest')
    }
    if (ticket.imagePolicy === 'masked' && !derived.effectiveImageAssist) {
      throw new Error('desktop-assist: masked image policy requested while image assistance is disabled')
    }

    this.consumedTickets.add(ticket.ticketId)
    let committed = false

    return {
      commit: () => {
        if (committed) return
        if (this.state === 'stopping' || this.state === 'terminated') {
          throw new Error('desktop-assist: launch cancelled before Agent publication')
        }
        /* Durably record Start BEFORE granting live Agent authority! */
        const targetStartTimeMs = ticket.targetStartTimeMs
        const validStartTimeMs = typeof targetStartTimeMs === 'number' && Number.isFinite(targetStartTimeMs) && targetStartTimeMs > 0
          ? targetStartTimeMs
          : undefined
        this.writer.recordTaskStart({
          sessionId,
          createdAtMs: this.nowMs(),
          appDisplayName: ticket.appDisplayName,
          mode: ticket.mode,
          teardownConfirmed: false,
          ...(validStartTimeMs !== undefined ? {
            targetAppInstance: {
              pid: ticket.targetPid,
              startTimeMs: validStartTimeMs,
              bundleId: ticket.targetBundleId,
            },
          } : {}),
        })
        committed = true
        this.owningAgentId = agentId
        this.owningSessionId = sessionId
        this.activeTicket = ticket
        this.verifiedRoute = expected
        this.activeTurnSeq = 1
        this.activeInstructionText = ticket.taskText
        this.drainingTurnSeq = undefined
        this.awaitingFollowup = false
        this.grantGeneration += 1
        this.revocationController = new AbortController()
        this.transition('active')
        this.issueObservationPermit()
      },
    }
  }

  /** Advance Guide me on native Next (grants one fresh observation permit). */
  grantNativeNext(): void {
    if (this.state !== 'active' || this.activeTicket?.mode !== 'guide') {
      throw new Error('desktop-assist: native Next requires active Guide me task')
    }
    this.issueObservationPermit()
  }

  /**
   * Pause and revoke current grant immediately on Take over or conflicting target input.
   * Sequenced callbacks with a stale lower `revocationSeq` are ignored. Duplicates at an
   * already-applied `revocationSeq` coalesce while paused or without positive
   * `observedPaused === true` evidence (preserving delayed-callback protection for existing
   * single-argument callers). When an intervening valid Resume left the runtime active at the
   * same `revocationSeq`, a genuine Take over carrying `observedPaused === true` is honored
   * immediately without granting authority or allowing premature reads.
   * @param revocationSeq - optional helper revocation sequence number.
   * @param observedPaused - optional native observer `paused` snapshot accompanying the control frame.
   */
  revokeAndPause(revocationSeq?: number, observedPaused?: boolean): void {
    if (this.state === 'terminated' || this.state === 'stopping' || this.state === 'unresolved') return
    if (typeof revocationSeq === 'number' && Number.isFinite(revocationSeq)) {
      if (revocationSeq < this.helperRevocationSeq) {
        return
      }
      if (revocationSeq <= this.lastPausedRevocationSeq && (this.state === 'paused' || observedPaused !== true)) {
        return
      }
      this.helperRevocationSeq = revocationSeq
      this.lastPausedRevocationSeq = revocationSeq
    }
    this.grantGeneration += 1
    this.observationPermitUsed = true
    this.drainingTurnSeq = undefined
    this.awaitingFollowup = false
    this.controlBindings.clear()
    this.transition('paused')
    this.flushMutationDrainWaiters()
    if (!this.revocationController.signal.aborted) {
      this.revocationController.abort(new LlmError('desktop-assist: grant revoked and paused', 'ABORTED'))
    }
  }

  /**
   * Resume a paused task ONLY via verified native Resume with monotonic revocationSeq; unresolved submissions require termination.
   * @param revocationSeq - optional helper revocation sequence number that must not lag behind prior revocations.
   */
  resumeFromNative(revocationSeq?: number): void {
    if (this.state !== 'paused') {
      throw new Error(`desktop-assist: cannot resume from state '${this.state}'`)
    }
    if (this.uncertainUiActionLatch !== undefined) {
      throw new Error('desktop-assist: bare Resume is blocked after an uncertain UI action; submit a new follow-up instruction')
    }
    if (typeof revocationSeq === 'number' && Number.isFinite(revocationSeq)) {
      if (revocationSeq < this.helperRevocationSeq) {
        throw new Error(
          `desktop-assist: rejected stale native Resume (seq=${String(revocationSeq)} < ${String(this.helperRevocationSeq)})`,
        )
      }
      this.helperRevocationSeq = revocationSeq
    }
    this.grantGeneration += 1
    this.drainingTurnSeq = undefined
    this.awaitingFollowup = false
    this.revocationController = new AbortController()
    this.transition('active')
    this.issueObservationPermit()
  }

  /**
   * Terminate the task immediately on Stop, bar closure, emergency shortcut, or ownership loss.
   * When `markTeardownConfirmed` is `false`, teardown confirmation is deferred until {@link confirmTeardown}
   * is called AFTER the helper Stop ACK and child shutdown complete.
   * @param options - optional teardown confirmation override.
   */
  revokeAndTerminate(options?: { readonly markTeardownConfirmed?: boolean }): void {
    const shouldMark = options?.markTeardownConfirmed ?? true
    if (this.state === 'terminated') {
      if (shouldMark && !this.inFlightToolCall && this.owningSessionId !== undefined) {
        this.pendingTeardownConfirmation = false
        this.writer.markTaskTeardownConfirmed(this.owningSessionId)
      }
      return
    }
    this.grantGeneration += 1
    this.observationPermitUsed = true
    this.drainingTurnSeq = undefined
    this.awaitingFollowup = false
    this.controlBindings.clear()
    this.transition('terminated')
    this.flushMutationDrainWaiters()
    if (!this.revocationController.signal.aborted) {
      this.revocationController.abort(new LlmError('desktop-assist: grant revoked and terminated', 'ABORTED'))
    }
    if (!shouldMark) {
      return
    }
    if (this.inFlightToolCall) {
      /* Defer teardownConfirmed until in-flight helper execution settles! */
      this.pendingTeardownConfirmation = true
    } else if (this.owningSessionId !== undefined) {
      this.writer.markTaskTeardownConfirmed(this.owningSessionId)
    }
  }

  /** Persist `teardownConfirmed = true` ONLY after helper Stop ACK and cleanup complete. */
  confirmTeardown(): void {
    if (this.state !== 'terminated') {
      this.revokeAndTerminate({ markTeardownConfirmed: false })
    }
    if (this.inFlightToolCall) {
      this.pendingTeardownConfirmation = true
      return
    }
    if (this.owningSessionId !== undefined) {
      this.pendingTeardownConfirmation = false
      this.writer.markTaskTeardownConfirmed(this.owningSessionId)
    }
  }

  /**
   * Dispatch admission guard rejecting agentless calls, foreign Agents, revoked grants,
   * and nested re-entrant tool calls within the owning Agent.
   */
  private assertToolCaller(callerAgentId: string | undefined): {
    readonly ticket: AssistLaunchTicket
    readonly sessionId: string
    readonly generation: number
  } {
    if (callerAgentId === undefined || callerAgentId === '') {
      throw new Error('desktop-assist: agentless tool invocation is forbidden')
    }
    if (this.owningAgentId === undefined || callerAgentId !== this.owningAgentId) {
      throw new Error('desktop-assist: tool invocation from non-owning Agent is forbidden')
    }
    if (this.activeTicket === undefined || this.owningSessionId === undefined || this.state !== 'active') {
      throw new Error(`desktop-assist: no active task grant (state=${this.state})`)
    }
    if (this.inFlightToolCall) {
      throw new Error('desktop-assist: nested or concurrent tool calls are forbidden')
    }
    return {
      ticket: this.activeTicket,
      sessionId: this.owningSessionId,
      generation: this.grantGeneration,
    }
  }

  /**
   * Execute `observe_app` under one consumed observation permit, sanitizing all field values
   * and raw coordinates out of the model-visible summary and verifying zero secure field reads.
   * @param callerAgentId - owning Agent ID authorized to invoke the tool.
   * @returns observation status and sanitized window summaries when observed.
   */
  async executeObserveApp(callerAgentId: string | undefined): Promise<
    | {
      readonly status: 'observed'
      readonly windows: readonly SanitizedWindowObservation[]
      readonly pendingMaskedView?: PendingMaskedViewPublication
    }
    | { readonly status: 'waiting' }
  > {
    const { ticket, generation } = this.assertToolCaller(callerAgentId)
    if (this.drainingTurnSeq !== undefined || this.observationPermitUsed || this.observationPermitGeneration !== generation) {
      return { status: 'waiting' }
    }
    this.observationPermitUsed = true
    this.inFlightToolCall = true
    try {
      const raw = await this.helper.observeApp(ticket.targetPid)
      if (raw.secureReadsAttempted > 0) {
        this.revokeAndTerminate({ markTeardownConfirmed: false })
        throw new Error('desktop-assist: security invariant violation — secure field read attempted')
      }
      if (this.grantGeneration !== generation || this.state !== 'active') {
        return { status: 'waiting' }
      }
      if (!raw.ok) {
        if (raw.error !== undefined && NATIVE_OBSERVATION_REVOCATION_ERRORS.has(raw.error)) {
          if (!Number.isFinite(raw.revocationSeq) || raw.revocationSeq < this.helperRevocationSeq) {
            this.controlBindings.clear()
            throw new Error(
              `desktop-assist: rejected stale observation with regressive revocationSeq (${String(raw.revocationSeq)} < ${String(this.helperRevocationSeq)})`,
            )
          }
          this.revokeAndPause(raw.revocationSeq, true)
          return { status: 'waiting' }
        }
        throw new Error(`desktop-assist: helper observation failed: ${raw.error ?? 'unknown'}`)
      }
      if (!Number.isFinite(raw.revocationSeq) || raw.revocationSeq < this.helperRevocationSeq) {
        this.controlBindings.clear()
        throw new Error(
          `desktop-assist: rejected stale observation with regressive revocationSeq (${String(raw.revocationSeq)} < ${String(this.helperRevocationSeq)})`,
        )
      }
      this.helperRevocationSeq = raw.revocationSeq
      this.controlBindings.clear()

      const canonicalAllowedDocs = ticket.allowedDocuments === undefined
        ? undefined
        : new Set(
          ticket.allowedDocuments
            .map(d => canonicalizeDocumentScopeIdentity(d))
            .filter((d): d is string => d !== undefined),
        )
      const sanitizedWindows: SanitizedWindowObservation[] = []
      for (const win of raw.windows) {
        if (canonicalAllowedDocs !== undefined) {
          const canonWinDoc = canonicalizeDocumentScopeIdentity(win.document)
          const windowAppScope = canonWinDoc?.startsWith('octopus-window://')
            ? `octopus-app://${canonWinDoc.slice('octopus-window://'.length).split('/')[0] ?? ''}`
            : undefined
          const docAllowed = canonWinDoc !== undefined && (
            canonicalAllowedDocs.has(canonWinDoc)
            || (windowAppScope !== undefined && canonicalAllowedDocs.has(windowAppScope))
          )
          if (!docAllowed) {
            continue
          }
        }
        const prevRev = this.windowRevisions.get(win.windowIndex) ?? 0
        const nextRev = prevRev + 1
        this.windowRevisions.set(win.windowIndex, nextRev)
        const windowRef = `win_${String(win.windowIndex)}_r${String(nextRev)}`
        const documentRef = `doc_${createHash('sha256').update(`${String(win.windowIndex)}:${win.document}`).digest('hex').slice(0, 12)}`
        const obsId = `obs_${randomUUID().slice(0, 8)}`
        const controls: SanitizedControlSummary[] = []

        for (let idx = 0; idx < win.controls.length && controls.length < this.policy.maxObservationNodes; idx += 1) {
          const ctrl = win.controls[idx]
          if (ctrl === undefined) continue
          /* Unpredictable opaque controlRef per observation prevents prespecifying future refs in multi-call turns. */
          const controlRef = `ctrl_${randomUUID().replaceAll('-', '').slice(0, 12)}`
          this.controlBindings.set(controlRef, {
            controlRef,
            windowRef,
            windowTitle: win.title,
            documentId: canonicalizeDocumentScopeIdentity(win.document) ?? win.document,
            windowIndex: win.windowIndex,
            targetRevision: nextRev,
            role: ctrl.role,
            identifier: ctrl.identifier,
            staticLabel: ctrl.staticLabel,
            localValueSha256: ctrl.localValueSha256 ?? '',
            ...(ctrl.elementToken === undefined ? {} : { elementToken: ctrl.elementToken }),
            ...(ctrl.editRevision === undefined ? {} : { editRevision: ctrl.editRevision }),
            editable: ctrl.editable,
            ...(ctrl.checked === undefined ? {} : { checked: ctrl.checked }),
            ...(ctrl.selected === undefined ? {} : { selected: ctrl.selected }),
            ...(ctrl.expanded === undefined ? {} : { expanded: ctrl.expanded }),
            ...(ctrl.insideTabGroup === undefined ? {} : { insideTabGroup: ctrl.insideTabGroup }),
          })
          let uiActionQualified: boolean | undefined
          if (this.policy.uiActionsEnabled && !ctrl.editable) {
            const deny = isHighImpactDenylistedUiControl({
              role: ctrl.role,
              identifier: ctrl.identifier,
              staticLabel: ctrl.staticLabel,
            })
            const target = {
              bundleId: ticket.targetBundleId,
              signingTeam: ticket.targetSigningTeam,
              version: ticket.targetVersion,
            }
            const matchedAny = !deny.denylisted && (
              matchUiActionAllowlistRule(this.policy.uiActionAllowlist, target, 'press', ctrl) !== undefined
              || matchUiActionAllowlistRule(this.policy.uiActionAllowlist, target, 'toggle', ctrl) !== undefined
              || matchUiActionAllowlistRule(this.policy.uiActionAllowlist, target, 'select', ctrl) !== undefined
            )
            uiActionQualified = matchedAny
          }
          controls.push({
            controlRef,
            windowRef,
            role: ctrl.role,
            staticLabel: ctrl.staticLabel,
            enabled: ctrl.enabled,
            focused: ctrl.focused,
            editable: ctrl.editable,
            isEmpty: ctrl.isEmpty,
            ...(ctrl.checked === undefined ? {} : { checked: ctrl.checked }),
            ...(ctrl.selected === undefined ? {} : { selected: ctrl.selected }),
            ...(ctrl.expanded === undefined ? {} : { expanded: ctrl.expanded }),
            ...(uiActionQualified === undefined ? {} : { uiActionQualified }),
          })
        }

        const digest = createHash('sha256').update(JSON.stringify(controls)).digest('hex')
        sanitizedWindows.push({
          observationId: obsId,
          windowRef,
          documentRef,
          targetRevision: nextRev,
          digest,
          controls,
        })
      }

      let serializedBytes = Buffer.byteLength(JSON.stringify(sanitizedWindows), 'utf8')
      if (serializedBytes > this.policy.maxObservationBytes) {
        const dropTailControls = (predicate: (c: SanitizedControlSummary) => boolean): void => {
          for (let wi = sanitizedWindows.length - 1; wi >= 0 && serializedBytes > this.policy.maxObservationBytes; wi -= 1) {
            const winEntry = sanitizedWindows[wi]
            if (winEntry === undefined || winEntry.controls.length === 0) continue
            const mutableControls = [...winEntry.controls]
            let modified = false
            for (let ci = mutableControls.length - 1; ci >= 0 && serializedBytes > this.policy.maxObservationBytes; ci -= 1) {
              const candidateCtrl = mutableControls[ci]
              if (candidateCtrl === undefined || !predicate(candidateCtrl)) continue
              mutableControls.splice(ci, 1)
              this.controlBindings.delete(candidateCtrl.controlRef)
              modified = true
              sanitizedWindows[wi] = {
                ...winEntry,
                controls: mutableControls,
                digest: createHash('sha256').update(JSON.stringify(mutableControls)).digest('hex'),
              }
              serializedBytes = Buffer.byteLength(JSON.stringify(sanitizedWindows), 'utf8')
            }
            if (modified) {
              sanitizedWindows[wi] = {
                ...winEntry,
                controls: mutableControls,
                digest: createHash('sha256').update(JSON.stringify(mutableControls)).digest('hex'),
              }
              serializedBytes = Buffer.byteLength(JSON.stringify(sanitizedWindows), 'utf8')
            }
          }
        }
        dropTailControls(c => !c.editable && c.uiActionQualified !== true && c.staticLabel.length === 0)
        if (serializedBytes > this.policy.maxObservationBytes) {
          dropTailControls(c => !c.editable && c.uiActionQualified === false)
        }
      }
      if (serializedBytes > this.policy.maxObservationBytes) {
        throw new Error(`desktop-assist: observation summary exceeds maxObservationBytes (${String(serializedBytes)})`)
      }

      const isStillActive = (): boolean =>
        this.state === 'active'
        && this.grantGeneration === generation
        && !this.revocationController.signal.aborted
      const verifiedZeroSecureReads = Number.isSafeInteger(raw.secureReadsAttempted)
        && raw.secureReadsAttempted === 0
      let pendingMaskedView: PendingMaskedViewPublication | undefined
      const candidate = raw.maskedView
      if (
        candidate !== undefined
        && verifiedZeroSecureReads
        && ticket.imagePolicy === 'masked'
        && this.policy.imageAssistEnabled
        && this.attachments?.publishVerifiedMaskedPng !== undefined
        && this.owningSessionId !== undefined
        && candidate.revocationSeq === raw.revocationSeq
      ) {
        const expectedPrefix = `win_${String(candidate.windowIndex)}_r`
        const matchingWindows = sanitizedWindows.filter(win => win.windowRef.startsWith(expectedPrefix))
        const matchedWin = matchingWindows.length === 1 ? matchingWindows[0] : undefined
        const pngBytes = matchedWin === undefined
          ? undefined
          : parseStrictPngBase64(candidate.pngBase64, candidate.width, candidate.height, this.policy.maxCropBytes)
        if (matchedWin !== undefined && pngBytes !== undefined && isStillActive()) {
          const pub = await this.attachments.publishVerifiedMaskedPng({
            sessionId: this.owningSessionId,
            observationId: matchedWin.observationId,
            windowRef: matchedWin.windowRef,
            targetRevision: matchedWin.targetRevision,
            revocationSeq: raw.revocationSeq,
            pngBytes,
            width: candidate.width,
            height: candidate.height,
            maxCropPixels: this.policy.maxCropPixels,
            maxCropBytes: this.policy.maxCropBytes,
            existingInlineImageCount: this.committedInlineImageCount,
            existingInlineBase64Bytes: this.committedInlineBase64Bytes,
            isStillActive,
            onPublishedNew: (id) => { this.recordOrphanMaskedView(id) },
          })
          if (pub.status === 'committed') {
            pendingMaskedView = {
              ref: pub.ref,
              normalizedBase64: pub.normalizedBase64,
              windowRef: matchedWin.windowRef,
              targetRevision: matchedWin.targetRevision,
              revocationSeq: raw.revocationSeq,
              generation,
              ...(pub.createdNewObject === undefined ? {} : { createdNewObject: pub.createdNewObject }),
            }
          }
        }
      }

      /* Revalidate generation, active state, and abort signal after EVERY async observation/publication outcome
         (including normalization rejections or missing images) so stale text or controls never leak across Take over / Resume! */
      if (!isStillActive()) {
        if (
          pendingMaskedView !== undefined
          && pendingMaskedView.createdNewObject !== false
          && !this.durableLoggedImages.has(String(pendingMaskedView.ref.attachmentId))
        ) {
          this.orphanAttachmentIds.add(String(pendingMaskedView.ref.attachmentId))
        }
        this.controlBindings.clear()
        return { status: 'waiting' }
      }
      this.observedGrantGeneration = generation

      return {
        status: 'observed',
        windows: sanitizedWindows,
        ...(pendingMaskedView === undefined ? {} : { pendingMaskedView }),
      }
    } finally {
      this.inFlightToolCall = false
      if (this.pendingTeardownConfirmation && this.owningSessionId !== undefined) {
        this.pendingTeardownConfirmation = false
        this.writer.markTaskTeardownConfirmed(this.owningSessionId)
      }
    }
  }

  /**
   * Execute `point_to_control` in Guide me or Do it for me mode using opaque control references only.
   * @param callerAgentId - owning Agent ID authorized to invoke the tool.
   * @param input - target opaque `controlRef` and user-facing guidance instruction.
   * @returns helper callout outcome and text-fallback indicator.
   */
  async executePointToControl(
    callerAgentId: string | undefined,
    input: { readonly controlRef: string; readonly instruction: string },
  ): Promise<{ readonly ok: boolean; readonly fallbackToText: boolean; readonly detail: string }> {
    const { generation } = this.assertToolCaller(callerAgentId)
    if (this.drainingTurnSeq !== undefined) {
      return { ok: false, fallbackToText: true, detail: 'turn draining for barge-in' }
    }
    const binding = this.controlBindings.get(input.controlRef)
    if (binding === undefined) {
      return { ok: false, fallbackToText: true, detail: 'stale or unknown controlRef' }
    }
    this.inFlightToolCall = true
    try {
      const speakText = this.policy.spokenFeedbackEnabled ? sanitizeAssistSpeakText(input.instruction) : undefined
      const result = await this.helper.pointToControl({
        windowIndex: binding.windowIndex,
        controlIdentifier: binding.identifier,
        controlTitle: binding.staticLabel,
        label: input.instruction,
        instruction: input.instruction,
        staticLabel: binding.staticLabel,
        ...(speakText !== undefined && speakText.length > 0 ? { speakText } : {}),
      })
      if (this.grantGeneration !== generation || this.state !== 'active') {
        return { ok: false, fallbackToText: true, detail: 'revoked during point_to_control' }
      }
      return result
    } finally {
      this.inFlightToolCall = false
      if (this.pendingTeardownConfirmation && this.owningSessionId !== undefined) {
        this.pendingTeardownConfirmation = false
        this.writer.markTaskTeardownConfirmed(this.owningSessionId)
      }
    }
  }

  /**
   * Execute `propose_edit` in Do it for me mode:
   * - Validates mode, allowlist, and control reference.
   * - Persists durable `prepared` row BEFORE authorizing helper.
   * - Runs single serialized non-activating helper edit + readback.
   * - Catches cancellation after possible submission inside `execute()` and returns schema-valid
   *   `unknown` result backed by durable evidence (preserving previously acknowledged `verified`
   *   if cancellation arrives after durable verification!).
   * - On durable `verified`, automatically grants a fresh observation permit so sequential edits
   *   continue without per-edit confirmation clicks.
   * @param callerAgentId - owning Agent ID authorized to invoke the tool.
   * @param input - tool call ID, opaque `controlRef`, requested text value, and optional abort signal.
   * @returns schema-valid {@link ProposeEditToolResult}.
   */
  async executeProposeEdit(
    callerAgentId: string | undefined,
    input: {
      readonly toolCallId: string
      readonly controlRef: string
      readonly requestedValue: string
      readonly signal?: AbortSignal
    },
  ): Promise<ProposeEditToolResult> {
    const { ticket, sessionId, generation } = this.assertToolCaller(callerAgentId)
    if (ticket.mode !== 'edit') {
      throw new Error('desktop-assist: propose_edit is not registered or permitted in Guide me mode')
    }
    if (this.preDispatchGuardBound && this.awaitingModelDeliveryAfterEdit) {
      return this.formatEditResult('none', 'rejected', 'Edit declined', 'unknown', 'unknown', false)
    }
    const binding = this.controlBindings.get(input.controlRef)
    if (binding === undefined || !binding.editable) {
      return this.formatEditResult('none', 'rejected', 'Edit declined', 'unknown', 'unknown', false)
    }
    /* Invalidate bindings & require a new model dispatch before another edit so a same-response
       multi-call cannot execute a second edit before the fresh observation is logged and delivered. */
    this.controlBindings.clear()
    this.awaitingModelDeliveryAfterEdit = true

    const allowlisted = this.policy.editAllowlist.some(entry =>
      (entry.bundleId === '*' || entry.bundleId === ticket.targetBundleId)
      && (entry.signingTeam === '*' || entry.signingTeam === ticket.targetSigningTeam)
      && compareDottedVersions(ticket.targetVersion, entry.minVersion) >= 0
      && compareDottedVersions(ticket.targetVersion, entry.maxVersion) <= 0
      && entry.controlRole === binding.role
      && (entry.controlIdentifier === undefined || entry.controlIdentifier === binding.identifier),
    )
    if (!allowlisted) {
      return this.formatEditResult('none', 'rejected', 'Edit declined', binding.staticLabel, binding.windowRef, false)
    }

    if (this.drainingTurnSeq !== undefined || input.signal?.aborted) {
      return this.formatEditResult('none', 'not-submitted', 'Edit not submitted', binding.staticLabel, binding.windowRef, false)
    }

    this.inFlightToolCall = true
    this.inFlightMutationCount += 1
    const actionId = `act_${randomUUID()}`
    try {
      /* 1. Durable `prepared` write inside execute() BEFORE authorizing helper. */
      try {
        this.writer.persistPrepared({
          actionId,
          sessionId,
          toolCallId: input.toolCallId,
          fieldLabel: binding.staticLabel || binding.identifier,
          windowRef: binding.windowRef,
          controlRef: binding.controlRef,
          ...(binding.documentId.length > 0 ? { documentId: binding.documentId } : {}),
          ...(binding.identifier.length > 0 ? { controlIdentifier: binding.identifier } : {}),
          sanitizedEvidence: 'prepared before helper submission',
          createdAtMs: this.nowMs(),
          updatedAtMs: this.nowMs(),
        })
      } catch {
        /* Re-read disk: a late deadline-exceeded INSERT may have committed! */
        const lateRow = this.writer.getAction(actionId)
        if (lateRow !== undefined) {
          const finalizedLate = this.tryPersistFinalPhase(actionId, 'not-submitted', 'late prepared commit cancelled before helper submission')
          if (!finalizedLate) {
            this.transitionIfNotTerminated('unresolved')
            return this.formatEditResult(
              actionId,
              'unknown',
              'Result unknown. Check the field',
              binding.staticLabel || binding.identifier,
              binding.windowRef,
              false,
            )
          }
        }
        return this.formatEditResult(
          actionId,
          'not-submitted',
          'Edit not submitted',
          binding.staticLabel || binding.identifier,
          binding.windowRef,
          false,
        )
      }

      this.transitionIfNotTerminated('delivering')
      const nativeResult = await this.helper.proposeEdit({
        targetPid: ticket.targetPid,
        windowIndex: binding.windowIndex,
        expectedWindowTitle: binding.windowTitle,
        expectedDocument: binding.documentId,
        controlIdentifier: binding.identifier,
        controlTitle: binding.staticLabel,
        controlRole: binding.role,
        ...(binding.elementToken === undefined ? {} : { elementToken: binding.elementToken }),
        ...(binding.editRevision === undefined ? {} : { expectedEditRevision: binding.editRevision }),
        expectedPrevSha256: binding.localValueSha256,
        newValue: input.requestedValue,
        expectedRevocationSeq: this.helperRevocationSeq,
      })

      if (nativeResult.outcome === 'refused-before-submission'
        || nativeResult.outcome === 'refused-focused'
        || nativeResult.outcome === 'refused-quiet-period'
        || nativeResult.outcome === 'refused-value-changed'
        || nativeResult.outcome === 'refused-revoked') {
        const finalizedNotSubmitted = this.tryPersistFinalPhase(actionId, 'not-submitted', nativeResult.detail)
        if (!finalizedNotSubmitted) {
          /* `prepared` row still survives on disk -> MUST NOT claim not-submitted! */
          this.transitionIfNotTerminated('unresolved')
          return this.formatEditResult(
            actionId,
            'unknown',
            'Result unknown. Check the field',
            binding.staticLabel || binding.identifier,
            binding.windowRef,
            false,
          )
        }
        /* Sticky termination & pause: late refusal after Stop or Take over MUST NEVER flip paused/terminated back to active! */
        if (this.state !== 'terminated' && this.state !== 'paused' && this.grantGeneration === generation) {
          if (nativeResult.outcome === 'refused-focused' || nativeResult.outcome === 'refused-revoked') {
            this.revokeAndPause()
          } else {
            this.transition('active')
          }
        }
        return this.formatEditResult(
          actionId,
          'not-submitted',
          nativeResult.outcome === 'refused-focused'
            ? 'Finish editing this field, then select Resume'
            : 'Edit not submitted',
          binding.staticLabel || binding.identifier,
          binding.windowRef,
          false,
        )
      }

      this.transitionIfNotTerminated('verifying')
      if (nativeResult.outcome === 'verified' && !input.signal?.aborted && this.grantGeneration === generation && this.state !== 'terminated') {
        try {
          this.writer.persistFinalPhase(actionId, 'verified', nativeResult.detail, this.nowMs())
        } catch {
          /* Re-read disk: a late deadline-exceeded commit might have succeeded on disk! */
          const onDisk = this.writer.getAction(actionId)
          if (onDisk?.phase === 'verified') {
            this.verifiedEditCount += 1
            this.transition('active')
            this.controlBindings.clear()
            this.issueObservationPermit()
            return this.formatEditResult(
              actionId,
              'verified',
              'Edit verified',
              binding.staticLabel || binding.identifier,
              binding.windowRef,
              false,
              { verifiedCount: this.verifiedEditCount },
            )
          }
          this.tryPersistFinalPhase(actionId, 'unknown', 'durable verified write failed')
          this.transition('unresolved')
          return this.formatEditResult(
            actionId,
            'unknown',
            'Result unknown. Check the field',
            binding.staticLabel || binding.identifier,
            binding.windowRef,
            false,
          )
        }
        this.verifiedEditCount += 1
        this.transition('active')
        this.controlBindings.clear()
        this.issueObservationPermit()
        return this.formatEditResult(
          actionId,
          'verified',
          'Edit verified',
          binding.staticLabel || binding.identifier,
          binding.windowRef,
          false,
          { verifiedCount: this.verifiedEditCount },
        )
      }

      /* Readback mismatch, timeout, AX error, or revocation/cancellation after possible submission -> unknown!
         Sticky termination: NEVER overwrite `terminated` back to `unresolved`.
         Recovery check becomes eligible only after post-termination reconciliation confirms teardown. */
      this.tryPersistFinalPhase(actionId, 'possibly-submitted', nativeResult.detail)
      this.transitionIfNotTerminated('unresolved')
      return this.formatEditResult(
        actionId,
        'unknown',
        'Result unknown. Check the field',
        binding.staticLabel || binding.identifier,
        binding.windowRef,
        false,
      )
    } catch (_execError: unknown) {
      this.tryPersistFinalPhase(actionId, 'unknown', 'interrupted after prepared')
      this.transitionIfNotTerminated('unresolved')
      return this.formatEditResult(
        actionId,
        'unknown',
        'Result unknown. Check the field',
        binding.staticLabel || binding.identifier,
        binding.windowRef,
        false,
      )
    } finally {
      this.inFlightToolCall = false
      this.inFlightMutationCount = Math.max(0, this.inFlightMutationCount - 1)
      if (this.inFlightMutationCount === 0) {
        this.flushMutationDrainWaiters()
      }
      if (this.pendingTeardownConfirmation && this.owningSessionId !== undefined) {
        this.pendingTeardownConfirmation = false
        this.writer.markTaskTeardownConfirmed(this.owningSessionId)
      }
    }
  }

  /**
   * Execute `perform_ui_action` in Do it for me mode when `uiActionsEnabled` is `true`:
   * - Validates mode, policy gate, `desiredChecked`, opaque `controlRef`, and anti-replay latch.
   * - Runs defense-in-depth high-impact denylist BEFORE positive `uiActionAllowlist` qualification;
   *   any denylisted or unqualified control performs ZERO AX clicks, records durable
   *   `requires-user-click`, and highlights the control via `pointToControl`.
   * - Persists durable `prepared` (`actionKind: 'ui_action'`) before helper submission and waits
   *   for target-anchored postcondition verification inside `inFlightMutationCount`.
   * - On post-submission uncertain outcome, sets `uncertainUiActionLatch`, pauses without replay,
   *   and grants zero continuation observation permits.
   * @param callerAgentId - owning Agent ID authorized to invoke the tool.
   * @param input - tool call ID, opaque `controlRef`, action verb, optional `desiredChecked`, and abort signal.
   * @returns schema-valid {@link ProposeEditToolResult}.
   */
  async executePerformUiAction(
    callerAgentId: string | undefined,
    input: {
      readonly toolCallId: string
      readonly controlRef: string
      readonly action: AssistUiActionType
      readonly desiredChecked?: boolean
      readonly signal?: AbortSignal
    },
  ): Promise<ProposeEditToolResult> {
    const { ticket, sessionId, generation } = this.assertToolCaller(callerAgentId)
    if (ticket.mode !== 'edit' || !this.policy.uiActionsEnabled) {
      throw new Error('desktop-assist: perform_ui_action is not registered or permitted by policy')
    }
    if (this.preDispatchGuardBound && this.awaitingModelDeliveryAfterEdit) {
      return this.formatEditResult('none', 'rejected', 'Action declined', 'unknown', 'unknown', false)
    }
    if (input.action === 'toggle') {
      if (typeof input.desiredChecked !== 'boolean') {
        return this.formatEditResult('none', 'not-submitted', 'Action not submitted', 'unknown', 'unknown', false)
      }
    } else if (input.desiredChecked !== undefined) {
      return this.formatEditResult('none', 'not-submitted', 'Action not submitted', 'unknown', 'unknown', false)
    }

    const binding = this.controlBindings.get(input.controlRef)
    if (binding === undefined) {
      return this.formatEditResult('none', 'rejected', 'Action declined', 'unknown', 'unknown', false)
    }
    this.controlBindings.clear()
    this.awaitingModelDeliveryAfterEdit = true

    const fieldLabel = binding.staticLabel || binding.identifier || binding.role
    const controlFingerprint = `${String(binding.windowIndex)}:${binding.role}:${binding.identifier}:${binding.staticLabel}`
    if (this.uncertainUiActionLatch !== undefined && this.uncertainUiActionLatch.controlFingerprint === controlFingerprint) {
      return this.formatEditResult('none', 'not-submitted', 'Action not submitted', fieldLabel, binding.windowRef, false)
    }

    const triggerRequiresUserClick = async (actionId: string, evidence: string): Promise<ProposeEditToolResult> => {
      this.tryPersistFinalPhase(actionId, 'requires-user-click', evidence)
      const prompt = 'This action requires your click — highlighted for you'
      try {
        await this.helper.pointToControl({
          windowIndex: binding.windowIndex,
          controlIdentifier: binding.identifier,
          controlTitle: binding.staticLabel,
          label: prompt,
          instruction: prompt,
          staticLabel: binding.staticLabel,
          ...(this.policy.spokenFeedbackEnabled ? { speakText: sanitizeAssistSpeakText(prompt) } : {}),
        })
      } catch {
        /* Highlight failure never escalates into an auto-click. */
      }
      return this.formatEditResult(actionId, 'requires-user-click', 'Action requires your click', fieldLabel, binding.windowRef, false)
    }

    const denyCheck = isHighImpactDenylistedUiControl({
      role: binding.role,
      identifier: binding.identifier,
      staticLabel: binding.staticLabel,
    })
    const matchedRule = denyCheck.denylisted
      ? undefined
      : matchUiActionAllowlistRule(
        this.policy.uiActionAllowlist,
        {
          bundleId: ticket.targetBundleId,
          signingTeam: ticket.targetSigningTeam,
          version: ticket.targetVersion,
        },
        input.action,
        binding,
      )

    if (denyCheck.denylisted || matchedRule === undefined) {
      const actionId = `act_${randomUUID()}`
      const reason = denyCheck.denylisted
        ? `high-impact denylist override (${denyCheck.category ?? 'blocked'})`
        : 'control failed positive uiActionAllowlist qualification'
      try {
        this.writer.persistPrepared({
          actionId,
          sessionId,
          toolCallId: input.toolCallId,
          actionKind: 'ui_action',
          uiActionType: input.action,
          ...(input.action === 'toggle' ? { desiredChecked: input.desiredChecked } : {}),
          fieldLabel,
          windowRef: binding.windowRef,
          controlRef: binding.controlRef,
          ...(binding.documentId.length > 0 ? { documentId: binding.documentId } : {}),
          ...(binding.identifier.length > 0 ? { controlIdentifier: binding.identifier } : {}),
          sanitizedEvidence: reason,
          createdAtMs: this.nowMs(),
          updatedAtMs: this.nowMs(),
        })
      } catch {
        return this.formatEditResult('none', 'requires-user-click', 'Action requires your click', fieldLabel, binding.windowRef, false)
      }
      return await triggerRequiresUserClick(actionId, reason)
    }

    if (this.drainingTurnSeq !== undefined || input.signal?.aborted) {
      return this.formatEditResult('none', 'not-submitted', 'Action not submitted', fieldLabel, binding.windowRef, false)
    }
    if (this.helper.performUiAction === undefined) {
      return this.formatEditResult('none', 'not-submitted', 'Action not submitted', fieldLabel, binding.windowRef, false)
    }

    this.inFlightToolCall = true
    this.inFlightMutationCount += 1
    const actionId = `act_${randomUUID()}`
    try {
      try {
        this.writer.persistPrepared({
          actionId,
          sessionId,
          toolCallId: input.toolCallId,
          actionKind: 'ui_action',
          uiActionType: input.action,
          ...(input.action === 'toggle' ? { desiredChecked: input.desiredChecked } : {}),
          fieldLabel,
          windowRef: binding.windowRef,
          controlRef: binding.controlRef,
          ...(binding.documentId.length > 0 ? { documentId: binding.documentId } : {}),
          ...(binding.identifier.length > 0 ? { controlIdentifier: binding.identifier } : {}),
          sanitizedEvidence: 'prepared UI action before helper submission',
          createdAtMs: this.nowMs(),
          updatedAtMs: this.nowMs(),
        })
      } catch {
        const lateRow = this.writer.getAction(actionId)
        if (lateRow !== undefined) {
          const finalizedLate = this.tryPersistFinalPhase(actionId, 'not-submitted', 'late prepared commit cancelled before helper submission')
          if (!finalizedLate) {
            this.uncertainUiActionLatch = { turnSeq: this.activeTurnSeq, controlFingerprint }
            this.transitionIfNotTerminated('unresolved')
            return this.formatEditResult(actionId, 'unknown', 'Action result unknown. Check the app window', fieldLabel, binding.windowRef, false)
          }
        }
        return this.formatEditResult(actionId, 'not-submitted', 'Action not submitted', fieldLabel, binding.windowRef, false)
      }

      this.transitionIfNotTerminated('delivering')
      const nativeResult = await this.helper.performUiAction({
        targetPid: ticket.targetPid,
        windowIndex: binding.windowIndex,
        expectedWindowTitle: binding.windowTitle,
        expectedDocument: binding.documentId,
        controlIdentifier: binding.identifier,
        controlTitle: binding.staticLabel,
        controlRole: binding.role,
        ...(binding.elementToken === undefined ? {} : { elementToken: binding.elementToken }),
        action: input.action,
        ...(input.desiredChecked === undefined ? {} : { desiredChecked: input.desiredChecked }),
        expectedRevocationSeq: this.helperRevocationSeq,
      })

      if (nativeResult.outcome === 'refused-requires-user-click') {
        if (this.state !== 'terminated' && this.state !== 'paused' && this.grantGeneration === generation) {
          this.transition('active')
        }
        return await triggerRequiresUserClick(actionId, nativeResult.detail)
      }

      if (
        nativeResult.outcome === 'refused-before-submission'
        || nativeResult.outcome === 'refused-quiet-period'
        || nativeResult.outcome === 'refused-precondition'
        || nativeResult.outcome === 'refused-revoked'
      ) {
        const finalizedNotSubmitted = this.tryPersistFinalPhase(actionId, 'not-submitted', nativeResult.detail)
        if (!finalizedNotSubmitted) {
          this.uncertainUiActionLatch = { turnSeq: this.activeTurnSeq, controlFingerprint }
          this.transitionIfNotTerminated('unresolved')
          return this.formatEditResult(actionId, 'unknown', 'Action result unknown. Check the app window', fieldLabel, binding.windowRef, false)
        }
        if (this.state !== 'terminated' && this.state !== 'paused' && this.grantGeneration === generation) {
          if (nativeResult.outcome === 'refused-revoked') {
            this.revokeAndPause()
          } else {
            this.transition('active')
          }
        }
        return this.formatEditResult(actionId, 'not-submitted', 'Action not submitted', fieldLabel, binding.windowRef, false)
      }

      this.transitionIfNotTerminated('verifying')
      if (nativeResult.outcome === 'verified' && !input.signal?.aborted && this.grantGeneration === generation && this.state !== 'terminated') {
        try {
          this.writer.persistFinalPhase(actionId, 'verified', nativeResult.detail, this.nowMs())
        } catch {
          const onDisk = this.writer.getAction(actionId)
          if (onDisk?.phase === 'verified') {
            this.verifiedUiActionCount += 1
            this.transition('active')
            this.controlBindings.clear()
            this.issueObservationPermit()
            return this.formatEditResult(actionId, 'verified', 'Action verified', fieldLabel, binding.windowRef, false, {
              verifiedCount: this.verifiedUiActionCount,
            })
          }
          this.tryPersistFinalPhase(actionId, 'unknown', 'durable verified UI action write failed')
          this.uncertainUiActionLatch = { turnSeq: this.activeTurnSeq, controlFingerprint }
          this.transitionIfNotTerminated('unresolved')
          return this.formatEditResult(actionId, 'unknown', 'Action result unknown. Check the app window', fieldLabel, binding.windowRef, false)
        }
        this.verifiedUiActionCount += 1
        this.transition('active')
        this.controlBindings.clear()
        this.issueObservationPermit()
        return this.formatEditResult(actionId, 'verified', 'Action verified', fieldLabel, binding.windowRef, false, {
          verifiedCount: this.verifiedUiActionCount,
        })
      }

      /* Post-submission timeout, AX error, or revocation: latch anti-replay, pause without auto-replay,
         and grant zero continuation observation permits. */
      this.tryPersistFinalPhase(actionId, 'unknown', nativeResult.detail)
      this.uncertainUiActionLatch = { turnSeq: this.activeTurnSeq, controlFingerprint }
      if (this.state !== 'terminated' && this.state !== 'paused') {
        this.revokeAndPause()
      }
      return this.formatEditResult(actionId, 'unknown', 'Action result unknown. Check the app window', fieldLabel, binding.windowRef, false)
    } catch (_execError: unknown) {
      this.tryPersistFinalPhase(actionId, 'unknown', 'interrupted after prepared UI action')
      this.uncertainUiActionLatch = { turnSeq: this.activeTurnSeq, controlFingerprint }
      this.transitionIfNotTerminated('unresolved')
      return this.formatEditResult(actionId, 'unknown', 'Action result unknown. Check the app window', fieldLabel, binding.windowRef, false)
    } finally {
      this.inFlightToolCall = false
      this.inFlightMutationCount = Math.max(0, this.inFlightMutationCount - 1)
      if (this.inFlightMutationCount === 0) {
        this.flushMutationDrainWaiters()
      }
      if (this.pendingTeardownConfirmation && this.owningSessionId !== undefined) {
        this.pendingTeardownConfirmation = false
        this.writer.markTaskTeardownConfirmed(this.owningSessionId)
      }
    }
  }

  /**
   * Record one verified masked-view occurrence that has been durably appended and flushed to
   * the session log. Decoupled from live dispatch authority so Pause/Cancel after durable
   * logging never strand valid history or create false orphans, while charging every logged
   * occurrence (including duplicate content IDs) against inline request budgets.
   * @param pending - committed masked-view publication whose reference is now durable on disk.
   */
  recordDurableLoggedMaskedView(pending: PendingMaskedViewPublication): void {
    const id = String(pending.ref.attachmentId)
    const record: AuthorizedMaskedImageRecord = {
      ref: pending.ref,
      base64: pending.normalizedBase64,
      windowRef: pending.windowRef,
      targetRevision: pending.targetRevision,
      revocationSeq: pending.revocationSeq,
    }
    this.durableLoggedImages.set(id, record)
    this.orphanAttachmentIds.delete(id)
    this.loggedAttachments.add(id)
    this.committedInlineImageCount += 1
    this.committedInlineBase64Bytes += pending.normalizedBase64.length
  }

  /**
   * Authorize a durably session-logged masked attachment for the CURRENT active grant,
   * requiring an active masked-image grant whose current generation has completed a valid
   * fresh observation (so compatible retained history reauthorizes ONLY after valid Resume +
   * fresh observation, never under a paused, revoked, or unobserved grant).
   * @param ref - durable attachment reference requested by `DeepSeekAdapter`.
   * @returns matching authorized record, or `undefined` when refused.
   */
  authorizeLoggedImageForActiveDispatch(ref: ImageAttachmentRef): AuthorizedMaskedImageRecord | undefined {
    if (
      this.activeTicket === undefined
      || this.activeTicket.imagePolicy !== 'masked'
      || !this.policy.imageAssistEnabled
      || this.state !== 'active'
      || this.revocationController.signal.aborted
      || this.observedGrantGeneration !== this.grantGeneration
    ) {
      return undefined
    }
    const id = String(ref.attachmentId)
    const entry = this.durableLoggedImages.get(id)
    if (
      entry === undefined
      || entry.ref.mediaType !== ref.mediaType
      || entry.ref.width !== ref.width
      || entry.ref.height !== ref.height
      || entry.ref.bytes !== ref.bytes
    ) {
      return undefined
    }
    this.authorizedImages.set(id, entry)
    this.loggedImageBase64s.add(entry.base64)
    this.loggedImageVariants.add(`${entry.ref.mediaType}:${entry.base64}`)
    return entry
  }

  /**
   * Authorize a committed masked attachment ONLY AFTER its {@link ImageAttachmentRef} has been
   * appended to the session log and durably flushed to disk under the same active grant.
   * Records the ID privately as an orphan (never deleting shared content-addressed objects) if
   * the grant was revoked or image policy no longer allows it.
   * @param pending - committed masked-view publication returned by {@link executeObserveApp}.
   * @returns `true` when authorized for model dispatch; `false` when refused and recorded as orphaned.
   */
  confirmLoggedMaskedView(pending: PendingMaskedViewPublication): boolean {
    const id = String(pending.ref.attachmentId)
    if (
      this.activeTicket === undefined
      || this.activeTicket.imagePolicy !== 'masked'
      || !this.policy.imageAssistEnabled
      || this.state !== 'active'
      || this.grantGeneration !== pending.generation
      || this.revocationController.signal.aborted
    ) {
      if (!this.durableLoggedImages.has(id)) {
        this.orphanAttachmentIds.add(id)
      }
      return false
    }
    this.recordDurableLoggedMaskedView(pending)
    const entry = this.durableLoggedImages.get(id)
    if (entry !== undefined) {
      this.authorizedImages.set(id, entry)
      this.loggedImageBase64s.add(entry.base64)
      this.loggedImageVariants.add(`${entry.ref.mediaType}:${entry.base64}`)
    }
    return true
  }

  /**
   * Privately record an attachment ID that was committed to the content-addressed store but
   * could not be durably logged before revocation or flush failure (without deleting shared objects).
   * Never records an ID already durably logged in this session.
   * @param attachmentId - content-addressed attachment ID.
   */
  recordOrphanMaskedView(attachmentId: string): void {
    if (!this.durableLoggedImages.has(attachmentId)) {
      this.orphanAttachmentIds.add(attachmentId)
    }
  }

  /**
   * Look up an authorized, session-logged masked attachment for the active task.
   * @param ref - durable attachment reference requested by `DeepSeekAdapter`.
   * @returns matching authorized record, or `undefined` when unlogged or mismatched.
   */
  getAuthorizedImage(ref: ImageAttachmentRef): AuthorizedMaskedImageRecord | undefined {
    const entry = this.authorizedImages.get(String(ref.attachmentId))
    if (entry === undefined) return undefined
    if (
      entry.ref.mediaType !== ref.mediaType
      || entry.ref.width !== ref.width
      || entry.ref.height !== ref.height
      || entry.ref.bytes !== ref.bytes
    ) {
      return undefined
    }
    return entry
  }

  /**
   * Return content-addressed attachment IDs committed by this task that were not durably logged.
   * @returns list of orphaned attachment IDs.
   */
  getOrphanAttachmentIds(): readonly string[] {
    return [...this.orphanAttachmentIds]
  }

  /**
   * Automatically save a masked PNG view as a session attachment when qualified and permitted,
   * rechecking policy, grant generation, pixel/byte caps, and cleaning up orphaned objects on
   * failure before session reference logging.
   * @param input - masked PNG bytes, dimensions, verification flag, grant generation, and log callback.
   * @returns storage outcome with persisted attachment ID or refusal reason.
   */
  async attachMaskedView(input: {
    readonly observationId: string
    readonly pngBytes: Buffer
    readonly width: number
    readonly height: number
    readonly maskedVerified: boolean
    readonly expectedGeneration: number
    readonly logReference: (attachmentId: string) => Promise<void>
  }): Promise<{ readonly stored: boolean; readonly attachmentId?: string; readonly reason?: string }> {
    if (this.activeTicket === undefined || this.owningSessionId === undefined) {
      return { stored: false, reason: 'no active task' }
    }
    if (this.activeTicket.imagePolicy !== 'masked' || !this.policy.imageAssistEnabled) {
      return { stored: false, reason: 'text-only mode' }
    }
    if (!input.maskedVerified) {
      return { stored: false, reason: 'mask verification failed' }
    }
    if (this.state !== 'active' || this.grantGeneration !== input.expectedGeneration) {
      return { stored: false, reason: 'grant revoked or generation changed' }
    }
    if (input.width * input.height > this.policy.maxCropPixels || input.pngBytes.length > this.policy.maxCropBytes) {
      return { stored: false, reason: 'crop exceeds pixel or byte limit' }
    }
    if (this.attachments === undefined) {
      return { stored: false, reason: 'attachment store unavailable' }
    }

    if (this.attachments.publishVerifiedMaskedPng !== undefined) {
      const pub = await this.attachments.publishVerifiedMaskedPng({
        sessionId: this.owningSessionId,
        observationId: input.observationId,
        windowRef: input.observationId,
        targetRevision: 0,
        revocationSeq: this.helperRevocationSeq,
        pngBytes: input.pngBytes,
        width: input.width,
        height: input.height,
        maxCropPixels: this.policy.maxCropPixels,
        maxCropBytes: this.policy.maxCropBytes,
        existingInlineImageCount: this.committedInlineImageCount,
        existingInlineBase64Bytes: this.committedInlineBase64Bytes,
        isStillActive: () => this.getState() === 'active'
          && this.grantGeneration === input.expectedGeneration
          && !this.revocationController.signal.aborted,
        onPublishedNew: (id) => { this.recordOrphanMaskedView(id) },
      })
      if (pub.status === 'rejected') {
        return { stored: false, reason: pub.reason }
      }
      const attachmentId = String(pub.ref.attachmentId)
      if (this.getState() !== 'active' || this.grantGeneration !== input.expectedGeneration) {
        if (pub.createdNewObject !== false) {
          this.recordOrphanMaskedView(attachmentId)
        }
        return { stored: false, reason: 'revoked before session reference logging (orphan recorded)' }
      }
      try {
        await input.logReference(attachmentId)
        const confirmed = this.confirmLoggedMaskedView({
          ref: pub.ref,
          normalizedBase64: pub.normalizedBase64,
          windowRef: input.observationId,
          targetRevision: 0,
          revocationSeq: this.helperRevocationSeq,
          generation: input.expectedGeneration,
          ...(pub.createdNewObject === undefined ? {} : { createdNewObject: pub.createdNewObject }),
        })
        if (!confirmed) {
          return { stored: false, reason: 'revoked during session reference logging (orphan recorded)' }
        }
        return { stored: true, attachmentId }
      } catch {
        if (pub.createdNewObject !== false) {
          this.recordOrphanMaskedView(attachmentId)
        }
        return { stored: false, reason: 'session reference logging failed (orphan recorded)' }
      }
    }

    if (this.attachments.saveMaskedPng === undefined || this.attachments.deleteAttachment === undefined) {
      return { stored: false, reason: 'attachment store unavailable' }
    }
    const attachmentId = await this.attachments.saveMaskedPng(input.pngBytes, {
      sessionId: this.owningSessionId,
      observationId: input.observationId,
    })

    if (this.getState() !== 'active' || this.grantGeneration !== input.expectedGeneration) {
      await this.attachments.deleteAttachment(attachmentId)
      return { stored: false, reason: 'revoked before session reference logging (orphan cleaned)' }
    }

    try {
      await input.logReference(attachmentId)
      this.loggedAttachments.add(attachmentId)
      this.loggedImageBase64s.add(input.pngBytes.toString('base64'))
      return { stored: true, attachmentId }
    } catch {
      await this.attachments.deleteAttachment(attachmentId)
      return { stored: false, reason: 'session reference logging failed (orphan cleaned)' }
    }
  }

  /**
   * Build the immediate pre-dispatch HTTP authorization gate passed to `DeepSeekAdapter.beforeDispatch`.
   * Revalidates active grant, generation, owning session ID, verified route/URL/model,
   * exact allowed headers, absence of `anthropic-beta` / compaction headers, fixed tool schemas,
   * and absence of unauthorized fields on EVERY HTTP attempt including internal retries.
   * @param expectedAnonymousUserId - existing anonymous user UUID expected on outbound headers.
   * @param authorized - optional exact API key, system prompt, task text, user payloads, and logged images.
   * @returns synchronous pre-dispatch request validator callback.
   */
  createPreDispatchGuard(
    expectedAnonymousUserId: string,
    authorized?: {
      readonly expectedApiKey?: string
      readonly expectedSystemPrompt?: string
      readonly expectedTaskText?: string
      readonly expectedInitialUserText?: string
      readonly authorizedUserTexts?: ReadonlySet<string>
      readonly allowedImageBase64s?: ReadonlySet<string>
    },
  ): (request: DeepSeekPreDispatchRequest) => void {
    this.preDispatchGuardBound = true
    const expectedGeneration = this.grantGeneration
    return (request: DeepSeekPreDispatchRequest) => {
      if (this.revocationController.signal.aborted
        || this.state !== 'active'
        || this.activeTicket === undefined
        || this.verifiedRoute === undefined) {
        throw new LlmError(`desktop-assist: blocked dispatch while state=${this.state}`, 'ABORTED')
      }
      if (this.grantGeneration !== expectedGeneration) {
        throw new LlmError('desktop-assist: blocked dispatch after grant generation changed', 'ABORTED')
      }
      if (request.provider !== ASSIST_APPROVED_PROVIDER_ID || request.model !== ASSIST_APPROVED_MODEL_ID) {
        throw new LlmError('desktop-assist: blocked dispatch for unapproved provider/model', 'INVALID_REQUEST')
      }
      if (request.url !== this.verifiedRoute.canonicalEndpointUrl) {
        throw new LlmError(
          `desktop-assist: blocked dispatch to mismatched endpoint '${request.url}' (expected '${this.verifiedRoute.canonicalEndpointUrl}')`,
          'INVALID_REQUEST',
        )
      }
      if (!expectedAnonymousUserId || expectedAnonymousUserId.trim() === '') {
        throw new LlmError('desktop-assist: missing or invalid existing anonymous user ID', 'INVALID_REQUEST')
      }
      if (request.sessionId !== this.owningSessionId) {
        throw new LlmError('desktop-assist: blocked dispatch with missing or foreign session ID', 'INVALID_REQUEST')
      }

      const lowerHeaders = new Map<string, string>()
      for (const [k, v] of Object.entries(request.headers)) {
        const lower = k.toLowerCase()
        if (FORBIDDEN_REQUEST_HEADERS.has(lower)) {
          throw new LlmError(`desktop-assist: blocked forbidden header '${lower}'`, 'INVALID_REQUEST')
        }
        if (!ALLOWED_REQUEST_HEADERS.has(lower)) {
          throw new LlmError(`desktop-assist: blocked unallowlisted header '${lower}'`, 'INVALID_REQUEST')
        }
        lowerHeaders.set(lower, v)
      }

      if (lowerHeaders.get('content-type') !== 'application/json'
        || lowerHeaders.get('accept') !== 'text/event-stream'
        || lowerHeaders.get('anthropic-version') !== '2023-06-01'
        || lowerHeaders.get('x-deepseek-harness-user-id') !== expectedAnonymousUserId
        || lowerHeaders.get('x-deepseek-harness-session-id') !== this.owningSessionId
        || !lowerHeaders.get('user-agent')
        || !lowerHeaders.get('x-api-key')) {
        throw new LlmError('desktop-assist: missing or mismatched required HTTP headers', 'INVALID_REQUEST')
      }
      if (authorized?.expectedApiKey !== undefined && lowerHeaders.get('x-api-key') !== authorized.expectedApiKey) {
        throw new LlmError('desktop-assist: blocked dispatch with mismatched API key', 'INVALID_REQUEST')
      }

      /* Inspect serialized JSON body: allowlist top-level fields, fixed tools, exact content & image policy. */
      let body: Record<string, unknown>
      try {
        body = JSON.parse(request.payload) as Record<string, unknown>
      } catch {
        throw new LlmError('desktop-assist: invalid serialized JSON payload', 'INVALID_REQUEST')
      }

      const allowedBodyKeys = new Set([
        'model', 'stream', 'messages', 'max_tokens', 'thinking', 'output_config',
        'system', 'temperature', 'stop_sequences', 'tools',
      ])
      for (const key of Object.keys(body)) {
        if (!allowedBodyKeys.has(key)) {
          throw new LlmError(`desktop-assist: blocked unapproved request extension field '${key}'`, 'INVALID_REQUEST')
        }
      }
      if (body.model !== ASSIST_APPROVED_MODEL_ID) {
        throw new LlmError('desktop-assist: payload model mismatch', 'INVALID_REQUEST')
      }
      if (authorized?.expectedSystemPrompt !== undefined && body.system !== authorized.expectedSystemPrompt) {
        throw new LlmError('desktop-assist: blocked dispatch with unauthorized system prompt', 'INVALID_REQUEST')
      }
      const allowedTools = new Set(this.admittedToolNames())
      const canonicalizeJson = (val: unknown): string => {
        if (val === null || typeof val !== 'object') return JSON.stringify(val)
        if (Array.isArray(val)) return `[${val.map(canonicalizeJson).join(',')}]`
        const rec = val as Record<string, unknown>
        const keys = Object.keys(rec).sort()
        return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalizeJson(rec[k])}`).join(',')}}`
      }
      const expectedToolSpecs: Readonly<Record<string, {
        readonly description: string
        readonly input_schema: Record<string, unknown>
      }>> = {
        observe_app: {
          description: 'Observe sanitized UI structure and opaque control references across related windows of the granted app.',
          input_schema: { type: 'object', properties: {}, additionalProperties: false },
        },
        point_to_control: {
          description: 'Point to a control by opaque controlRef to guide the user.',
          input_schema: {
            type: 'object',
            properties: {
              controlRef: { type: 'string' },
              instruction: { type: 'string' },
            },
            required: ['controlRef', 'instruction'],
            additionalProperties: false,
          },
        },
        propose_edit: {
          description: 'Submit one serialized background edit to an allowlisted non-focused text field by opaque controlRef.',
          input_schema: {
            type: 'object',
            properties: {
              controlRef: { type: 'string' },
              requestedValue: { type: 'string' },
            },
            required: ['controlRef', 'requestedValue'],
            additionalProperties: false,
          },
        },
        perform_ui_action: {
          description: 'Execute one positively qualified in-window UI control action (press, toggle, or select) by opaque controlRef.',
          input_schema: {
            type: 'object',
            properties: {
              controlRef: { type: 'string' },
              action: { type: 'string', enum: ['press', 'toggle', 'select'] },
              desiredChecked: { type: 'boolean' },
            },
            required: ['controlRef', 'action'],
            additionalProperties: false,
          },
        },
      }
      if (!Array.isArray(body.tools)) {
        throw new LlmError('desktop-assist: blocked request missing required mode-specific tool inventory', 'INVALID_REQUEST')
      }
      const seenToolNames = new Set<string>()
      for (const t of body.tools) {
        const obj = typeof t === 'object' && t !== null ? t as Record<string, unknown> : undefined
        const name = obj !== undefined && typeof obj.name === 'string' ? obj.name : ''
        if (!allowedTools.has(name)) {
          throw new LlmError(`desktop-assist: blocked unapproved tool '${name}' in serialized request`, 'INVALID_REQUEST')
        }
        if (seenToolNames.has(name)) {
          throw new LlmError(`desktop-assist: blocked duplicate tool '${name}' in serialized request`, 'INVALID_REQUEST')
        }
        seenToolNames.add(name)
        const expected = expectedToolSpecs[name]
        const schema = obj !== undefined && typeof obj.input_schema === 'object' && obj.input_schema !== null
          ? obj.input_schema as Record<string, unknown>
          : undefined
        if (obj === undefined || expected === undefined || schema === undefined) {
          throw new LlmError(`desktop-assist: blocked invalid tool input_schema for '${name}'`, 'INVALID_REQUEST')
        }
        if (obj.description !== expected.description) {
          throw new LlmError(`desktop-assist: blocked altered tool description for '${name}'`, 'INVALID_REQUEST')
        }
        /* Normalize absent additionalProperties from defineTool while rejecting explicit additionalProperties=true or extra keywords! */
        const normalizedExpected = { ...expected.input_schema }
        const normalizedActual = { ...schema }
        if (normalizedActual.additionalProperties === undefined) {
          delete normalizedExpected.additionalProperties
        }
        if (canonicalizeJson(normalizedActual) !== canonicalizeJson(normalizedExpected)) {
          throw new LlmError(`desktop-assist: blocked altered tool input_schema for '${name}'`, 'INVALID_REQUEST')
        }
        for (const toolKey of Object.keys(obj)) {
          if (toolKey !== 'name' && toolKey !== 'description' && toolKey !== 'input_schema') {
            throw new LlmError(`desktop-assist: blocked extra tool field '${toolKey}' on '${name}'`, 'INVALID_REQUEST')
          }
        }
      }
      if (seenToolNames.size !== allowedTools.size) {
        throw new LlmError(
          `desktop-assist: blocked incomplete tool inventory (got ${String(seenToolNames.size)}, expected ${String(allowedTools.size)})`,
          'INVALID_REQUEST',
        )
      }
      if (request.payload.includes('"file_id"')) {
        throw new LlmError('desktop-assist: blocked provider Files API file_id reference', 'INVALID_REQUEST')
      }

      /* Verify image blocks against active imagePolicy (zero images in text-only mode; only logged masked bytes in masked mode). */
      const allowImages = this.activeTicket.imagePolicy === 'masked' && this.policy.imageAssistEnabled
      const effectiveAllowedImages = authorized?.allowedImageBase64s ?? this.loggedImageBase64s
      const expectedTask = authorized?.expectedTaskText ?? this.activeTicket.taskText
      const expectedInitial = authorized?.expectedInitialUserText
      const authorizedTexts = authorized?.authorizedUserTexts
      const messages = Array.isArray(body.messages) ? body.messages : []
      let sawExpectedTask = expectedTask.length === 0
      const inspectContentBlock = (blk: unknown, isUserMsg: boolean, isFirstUserMsg: boolean): void => {
        if (typeof blk !== 'object' || blk === null) return
        const b = blk as Record<string, unknown>
        if (b.type === 'text' && typeof b.text === 'string' && expectedTask.length > 0) {
          if (authorizedTexts !== undefined && authorizedTexts.size > 0 && isUserMsg) {
            if (!authorizedTexts.has(b.text)) {
              throw new LlmError('desktop-assist: blocked altered observation/task payload in user message', 'INVALID_REQUEST')
            }
            sawExpectedTask = true
          } else if (expectedInitial !== undefined && isFirstUserMsg) {
            if (b.text !== expectedInitial) {
              throw new LlmError('desktop-assist: blocked altered initial observation/task payload', 'INVALID_REQUEST')
            }
            sawExpectedTask = true
          } else if (b.text === expectedTask) {
            sawExpectedTask = true
          } else if (expectedInitial === undefined && b.text.startsWith(`${expectedTask}\n\nObservation:\n`)) {
            const obsSlice = b.text.slice(`${expectedTask}\n\nObservation:\n`.length)
            try {
              const parsedObs: unknown = JSON.parse(obsSlice)
              if (!Array.isArray(parsedObs)) throw new Error('non-array')
              sawExpectedTask = true
            } catch {
              throw new LlmError('desktop-assist: blocked altered or trailing text after observation payload', 'INVALID_REQUEST')
            }
          }
        }
        if (b.type === 'image') {
          if (!allowImages) {
            throw new LlmError('desktop-assist: blocked image block while task is text-only', 'INVALID_REQUEST')
          }
          const src = typeof b.source === 'object' && b.source !== null ? b.source as Record<string, unknown> : undefined
          if (src?.type !== 'base64' || typeof src.data !== 'string') {
            throw new LlmError('desktop-assist: blocked non-base64 image source', 'INVALID_REQUEST')
          }
          if (authorized?.allowedImageBase64s !== undefined) {
            if (!authorized.allowedImageBase64s.has(src.data)) {
              throw new LlmError('desktop-assist: blocked unlogged or unauthorized image bytes', 'INVALID_REQUEST')
            }
          } else if (this.loggedImageVariants.size > 0) {
            if (typeof src.media_type !== 'string' || !this.loggedImageVariants.has(`${src.media_type}:${src.data}`)) {
              throw new LlmError('desktop-assist: blocked unlogged or unauthorized image variant', 'INVALID_REQUEST')
            }
          } else if (!effectiveAllowedImages.has(src.data)) {
            throw new LlmError('desktop-assist: blocked unlogged or unauthorized image bytes', 'INVALID_REQUEST')
          }
        }
        if (b.type === 'tool_result' && Array.isArray(b.content)) {
          for (const nested of b.content) inspectContentBlock(nested, false, false)
        }
      }
      let seenFirstUser = false
      for (const msg of messages) {
        if (typeof msg !== 'object' || msg === null) continue
        const msgRec = msg as Record<string, unknown>
        const isUserMsg = msgRec.role === 'user'
        const isFirstUser = !seenFirstUser && isUserMsg
        if (isFirstUser) seenFirstUser = true
        const content = msgRec.content
        if (Array.isArray(content)) {
          for (const blk of content) inspectContentBlock(blk, isUserMsg, isFirstUser)
        }
      }
      if (!sawExpectedTask) {
        throw new LlmError('desktop-assist: blocked dispatch missing authorized task text', 'INVALID_REQUEST')
      }
      this.awaitingModelDeliveryAfterEdit = false
    }
  }

  private issueObservationPermit(): void {
    this.observationPermitGeneration = this.grantGeneration
    this.observationPermitUsed = false
  }

  private transition(next: DesktopAssistState): void {
    this.state = next
    this.transitionSeq += 1
  }

  private transitionIfNotTerminated(next: DesktopAssistState): void {
    if (this.state !== 'terminated') {
      this.transition(next)
    }
  }

  private tryPersistFinalPhase(
    actionId: string,
    phase: Exclude<AssistActionPhase, 'prepared'>,
    evidence: string,
  ): boolean {
    try {
      this.writer.persistFinalPhase(actionId, phase, evidence, this.nowMs())
      return true
    } catch {
      /* Preserve acknowledged `prepared` row when final SQLite write fails. */
      return false
    }
  }

  private formatEditResult(
    actionId: string,
    status: AssistActionPhase,
    render: string,
    fieldLabel: string,
    windowRef: string,
    recoveryEligible: boolean,
    value?: { readonly verifiedCount: number },
  ): ProposeEditToolResult {
    return {
      actionId,
      status,
      render,
      presentationMeta: {
        actionId,
        status,
        fieldLabel,
        windowRef,
        recoveryEligible,
      },
      ...(value === undefined ? {} : { value }),
    }
  }
}

function compareDottedVersions(a: string, b: string): number {
  const pa = a.split('.').map(part => Number.parseInt(part, 10) || 0)
  const pb = b.split('.').map(part => Number.parseInt(part, 10) || 0)
  const len = Math.max(pa.length, pb.length)
  for (let i = 0; i < len; i += 1) {
    const da = pa[i] ?? 0
    const db = pb[i] ?? 0
    if (da !== db) return da < db ? -1 : 1
  }
  return 0
}
