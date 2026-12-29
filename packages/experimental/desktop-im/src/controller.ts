/** Serialized per-channel settings transactions and owned platform lifetimes. */
import { randomInt, randomUUID, timingSafeEqual } from 'node:crypto'
import {
  DESKTOP_IM_PAIRING_CODE_ALPHABET,
  parseCardGeneration,
  type CardChannel,
  type CardGeneration,
  type IncomingImMessage,
} from '@deepseek-ai/dsh-experimental-im-feishu/desktop'
import { chmod, mkdir, readFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import {
  beginFeishuQrInputSchema,
  beginPairingInputSchema,
  channelSchema,
  confirmPairingInputSchema,
  connectionConfigSchema,
  normalizePersistedConnectionConfig,
  retryFeishuPendingInputSchema,
  type BeginFeishuQrInput,
  type BeginPairingInput,
  type ConfirmPairingInput,
  type ConnectionConfig,
  type FeishuDomain,
  type FeishuQrState,
  type ImChannel,
  type ImPairingIdentity,
  type ImPairingState,
  type ImSnapshot,
  type RetryFeishuPendingInput,
} from './schema.ts'
import {
  FeishuQrConflictError,
  readFeishuPending,
  removeFeishuPending,
  storedSecretRefSchema,
  writeFeishuPending,
  type FeishuPendingRecord,
  type FeishuQrProbeFn,
  type FeishuRegisterAppResult,
  type PreviousStoredRecord,
} from './feishu-qr.ts'

/** Runtime resources owned by one saved desktop connection or temporary pairing listener. */
export interface ImConnection {
  readonly cards?: CardChannel

  start(): Promise<void>
  isConnected(): boolean
  /** Report whether at least one authorized inbound owner message has been admitted. */
  hasVerifiedInbound?(): boolean
  hasDeliveryFailure(): boolean
  close(): Promise<void>
}
/** Secret storage and runtime composition supplied by the Host. */
export interface ImControllerOwner {
  hasSecret(this: void, channel: ImChannel, secretRef: string | null): Promise<boolean>
  getSecret(this: void, channel: ImChannel, secretRef: string | null): Promise<string | undefined>
  setSecret(this: void, channel: ImChannel, secret: string, secretRef: string | null): Promise<void>
  deleteSecret(this: void, channel: ImChannel, secretRef: string): Promise<void>
  create(this: void, channel: ImChannel, config: ConnectionConfig, onFailure: () => void,
    test: boolean, generation: CardGeneration, secretRef: string | null): Promise<ImConnection>
  createPairing(
    this: void,
    channel: ImChannel,
    appId: string,
    secret: string,
    onMessage: (event: IncomingImMessage) => void,
    feishuDomain?: FeishuDomain,
  ): Promise<ImConnection>
  validate(this: void, config: ConnectionConfig): Promise<ConnectionConfig>
  /** Optional Feishu/Lark bot metadata, scopes, and welcome DM probe for QR onboarding. */
  probeFeishuQr?: FeishuQrProbeFn | undefined
}
/** Timing configuration for in-memory pairing challenges. */
export interface ImControllerOptions {
  /** Lifetime of a single-use pairing code in milliseconds. */
  readonly pairingTimeoutMs?: number
  /** Wall-clock reader; defaults to `Date.now`. */
  readonly now?: () => number
}
/** Optional in-lock authorization hook run against the exact target App ID before opening a transport. */
export interface ImListenerAuthorizationOptions {
  /** Rejects when opening a local listener, probe, or pairing transport for `appId` is currently forbidden. */
  readonly authorizeAppId?: (appId: string) => Promise<void>
  /** Optional callback triggered when a fallback `awaiting_first_dm` listener captures owner DM identity. */
  readonly onAwaitingFirstDmCaptured?: (attemptId: string) => void
}
const storedSchema = z.object({
  schemaVersion: z.literal(1),
  config: connectionConfigSchema,
  enabled: z.boolean(),
  generation: z.uuid().optional(),
  secretRef: storedSecretRefSchema.optional(),
}).strict()
const DEFAULT_PAIRING_TIMEOUT_MS = 300_000

/** Generate one 120-bit single-use human-copyable pairing code without lookalike characters. */
function generatePairingCode(): string {
  const groups: string[] = []
  for (let group = 0; group < 4; group += 1) {
    let part = ''
    for (let index = 0; index < 6; index += 1) {
      part += DESKTOP_IM_PAIRING_CODE_ALPHABET.charAt(randomInt(0, DESKTOP_IM_PAIRING_CODE_ALPHABET.length))
    }
    groups.push(part)
  }
  return `OCTOPUS-${groups.join('-')}`
}

/** Compare two UTF-8 strings in constant time when their byte lengths match. */
function constantTimeEquals(left: string, right: string): boolean {
  const leftBuf = Buffer.from(left, 'utf8')
  const rightBuf = Buffer.from(right, 'utf8')
  if (leftBuf.length !== rightBuf.length) return false
  return timingSafeEqual(leftBuf, rightBuf)
}

interface ActivePairing {
  readonly attemptId: string
  status: ImPairingState['status']
  readonly appId: string
  readonly expectedChatId: string | null
  readonly domain: FeishuDomain | undefined
  code: string | null
  readonly expiresAtMs: number
  readonly expiresAt: string
  detected: ImPairingIdentity | null
  error: ImPairingState['error']
  /** Transient secret held only in memory until confirmPairing writes it or the attempt settles. */
  pendingSecret: string | null
  readonly usingStoredSecret: boolean
  /** Exact credential reference captured when starting same-app stored-secret pairing. */
  readonly storedSecretRef: string | null
  transport: ImConnection | undefined
  timer: ReturnType<typeof setTimeout> | undefined
  closing: Promise<void> | undefined
}

interface ActiveFeishuQr {
  readonly attemptId: string
  status: FeishuQrState['status']
  qrUrl: string | null
  expiresAt: string | null
  domain: FeishuDomain
  appId: string | null
  botName: string | null
  pairingCode: string | null
  missingScopes: string[]
  ungrantedRequestedScopes: string[]
  cancelledMayHaveCreatedApp: boolean
  error: FeishuQrState['error']
  qrShown: boolean
  readonly abortController: AbortController
  readonly cwd: string
  readonly provider: string
  readonly model: string
  readonly repairPendingApp: boolean
}

interface ActiveQrDmListener {
  readonly attemptId: string
  readonly appId: string
  readonly ownerOpenId: string | null
  readonly pairingCode: string | null
  matched: boolean
  detected: { readonly ownerOpenId: string; readonly chatId: string; readonly tenantId: string } | null
  transport: ImConnection | undefined
  closing: Promise<void> | undefined
}

/** Prepared Feishu/Lark QR onboarding session returned before lock-free `registerApp` polling begins. */
export interface PreparedFeishuQrAttempt {
  readonly attemptId: string
  readonly signal: AbortSignal
  readonly repairAppId: string | undefined
  readonly appName: string | undefined
}

/** One channel's serialized mutations; secrets never enter its JSON or returned snapshots. */
export class ImConnectionController {
  private config: ConnectionConfig | null = null
  private enabled = false
  private generation = parseCardGeneration(randomUUID())
  /** Opaque per-generation credential key, or null for v1 legacy channel-ref bindings. */
  private secretRef: string | null = null
  private phase: ImSnapshot['phase'] = 'off'
  private error: ImSnapshot['error'] = null
  private connection: ImConnection | undefined
  private pairing: ActivePairing | undefined
  private pendingFeishu: FeishuPendingRecord | null = null
  private activeQr: ActiveFeishuQr | undefined
  private awaitingDm: ActiveQrDmListener | undefined
  private readonly pairingTimeoutMs: number
  private readonly now: () => number
  private tail: Promise<unknown> = Promise.resolve()
  private disposed = false

  /**
   * @param channel - Concrete platform.
   * @param directory - Private settings home.
   * @param owner - Credential and runtime owner.
   * @param options - Optional pairing timeout and clock configuration.
   */
  constructor(
    readonly channel: ImChannel,
    private readonly directory: string,
    private readonly owner: ImControllerOwner,
    options: ImControllerOptions = {},
  ) {
    this.pairingTimeoutMs = options.pairingTimeoutMs ?? DEFAULT_PAIRING_TIMEOUT_MS
    this.now = options.now ?? (() => Date.now())
  }

  /** Restore the saved configuration and enabled choice.
   * @param shouldSuppressAutoConnect - Optional predicate returning true when a saved App ID has a durable cloud
   *   transfer hold and must not auto-connect on startup.
   * @returns Completion after restoration; corrupt files fail loudly.
   */
  load(shouldSuppressAutoConnect?: (config: ConnectionConfig) => boolean): Promise<void> {
    return this.mutate(async () => {
      try { await this.loadSaved(shouldSuppressAutoConnect) }
      catch (error) { this.phase = 'error'; this.error = 'storage'; throw error }
    })
  }

  private async loadSaved(shouldSuppressAutoConnect?: (config: ConnectionConfig) => boolean): Promise<void> {
    channelSchema.parse(this.channel)
    let saved: z.output<typeof storedSchema> | null = null
    try {
      const text = await readFile(this.file(), 'utf8')
      saved = storedSchema.parse(JSON.parse(text))
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
    }
    if (this.channel === 'feishu') {
      saved = await this.recoverFeishuPendingOnLoad(saved)
    }
    if (saved === null) return
    if (saved.secretRef !== undefined && !saved.secretRef.startsWith(`desktop-im/${this.channel}-`)) {
      throw new Error('Stored IM credential reference does not match channel')
    }
    this.config = saved.config
    this.enabled = saved.enabled
    this.secretRef = saved.secretRef ?? null
    if (saved.generation !== undefined) this.generation = parseCardGeneration(saved.generation)
    else await this.persist(this.config, this.enabled, this.generation, this.secretRef)
    if (this.enabled && !shouldSuppressAutoConnect?.(this.config)) {
      try { await this.connect(false, this.config) } catch (_error) { this.phase = 'error'; this.error = 'startup' }
    }
  }

  private async recoverFeishuPendingOnLoad(
    saved: z.output<typeof storedSchema> | null,
  ): Promise<z.output<typeof storedSchema> | null> {
    let pending = await readFeishuPending(this.directory)
    if (pending === null) {
      this.pendingFeishu = null
      return saved
    }
    let effectiveSaved = saved
    if (pending.promotionStage === 'switching') {
      const step4Committed = effectiveSaved !== null
        &&  effectiveSaved.enabled
        && effectiveSaved.secretRef === pending.secretRef
      if (step4Committed) {
        const priorRef = pending.previousStoredRecord?.secretRef ?? null
        if (priorRef !== null && priorRef !== pending.secretRef) {
          await this.owner.deleteSecret(this.channel, priorRef).catch(() => undefined)
        }
        await removeFeishuPending(this.directory)
        this.pendingFeishu = null
        return effectiveSaved
      }
      if (pending.previousStoredRecord !== null) {
        const restored = pending.previousStoredRecord
        await this.persist(restored.config, restored.enabled, parseCardGeneration(restored.generation), restored.secretRef)
        effectiveSaved = {
          schemaVersion: 1,
          config: normalizePersistedConnectionConfig(restored.config),
          enabled: restored.enabled,
          generation: restored.generation,
          ...(restored.secretRef === null ? {} : { secretRef: restored.secretRef }),
        }
      } else {
        await this.unlinkSavedFile()
        effectiveSaved = null
      }
      pending = {
        ...pending,
        promotionStage: 'staged',
        previousStoredRecord: null,
        updatedAt: new Date(this.now()).toISOString(),
      }
      await writeFeishuPending(this.directory, pending)
    }
    if (effectiveSaved !== null && effectiveSaved.secretRef === pending.secretRef) {
      await removeFeishuPending(this.directory)
      this.pendingFeishu = null
      return effectiveSaved
    }
    this.pendingFeishu = pending
    return effectiveSaved
  }

  /** Read the current connection state without exposing credentials.
   * @returns Redacted status, saved settings, and any active in-memory pairing state.
   */
  async snapshot(): Promise<ImSnapshot> {
    this.enforcePairingExpiry()
    const deliveryFailure = this.connection?.hasDeliveryFailure() === true
    const phase = deliveryFailure ? 'error'
      : this.phase === 'connected' && this.connection && !this.connection.isConnected() ? 'connecting' : this.phase
    const pairing = this.pairing === undefined ? undefined : this.projectPairing(this.pairing)
    const inboundVerified = this.connection?.hasVerifiedInbound?.() === true
    const feishuQr = this.channel === 'feishu' ? this.projectFeishuQr() : undefined
    return {
      channel: this.channel,
      config: this.config ? { ...this.config } : null,
      enabled: this.enabled,
      secretConfigured: await this.owner.hasSecret(this.channel, this.secretRef),
      phase,
      error: this.error ?? (deliveryFailure ? 'delivery' : null),
      ...(pairing === undefined ? {} : { pairing }),
      ...(inboundVerified ? { inboundVerified: true } : {}),
      ...(feishuQr === undefined ? {} : { feishuQr }),
    }
  }

  /**
   * Stop the channel and save its new authorization and execution settings.
   * @param input - Untrusted form settings.
   * @param secret - Optional replacement; blank retains existing secret.
   * @returns Saved, disabled status.
   */
  save(input: ConnectionConfig, secret: string): Promise<ImSnapshot> {
    return this.mutate(async () => {
      const config = await this.owner.validate(connectionConfigSchema.parse(input))
      const replacement = z.string().max(8192).parse(secret).trim()
      if (replacement === '') {
        if (this.config !== null && this.config.appId !== config.appId) {
          throw new Error('Enter the app secret for the new App ID before saving')
        }
        if (!await this.owner.hasSecret(this.channel, this.secretRef)) {
          throw new Error('Enter the app secret before saving')
        }
      }
      await this.clearPairing()
      await this.disable()
      const previousSecretRef = this.secretRef
      const stagedSecretRef = replacement ? this.createSecretRef() : null
      if (stagedSecretRef !== null) {
        await this.owner.setSecret(this.channel, replacement, stagedSecretRef)
      }
      const nextSecretRef = stagedSecretRef ?? previousSecretRef
      try { await this.persist(config, false, this.generation, nextSecretRef) }
      catch (_error) {
        if (stagedSecretRef !== null) {
          await this.owner.deleteSecret(this.channel, stagedSecretRef).catch(() => undefined)
        }
        this.phase = 'error'; this.error = 'storage'
        throw new Error('IM settings could not be saved')
      }
      this.config = config
      this.secretRef = nextSecretRef
      this.error = null
      if (stagedSecretRef !== null && previousSecretRef !== null && previousSecretRef !== stagedSecretRef) {
        await this.owner.deleteSecret(this.channel, previousSecretRef).catch(() => undefined)
      }
      return this.snapshot()
    })
  }

  /**
   * Apply the enabled choice after queued settings mutations finish.
   * @param enabled - Explicit operator choice.
   * @param options - Optional in-lock authorization hook for the exact configured App ID.
   * @returns Status only after connection or shutdown settles.
   */
  setEnabled(enabled: boolean, options?: ImListenerAuthorizationOptions): Promise<ImSnapshot> {
    return this.mutate(async () => {
      z.boolean().parse(enabled)
      if (!enabled) await this.disable()
      else {
        const targetConfig = this.config
        if (targetConfig !== null) {
          await options?.authorizeAppId?.(targetConfig.appId)
        }
        this.assertNoActivePairing('enable')
        if (targetConfig === null) throw new Error('Save IM settings first')
        await this.clearPairing()
        await this.disable()
        await this.connect(false, targetConfig)
        try { await this.persist(targetConfig, true) }
        catch (_error) {
          const stopped = await Promise.allSettled([this.stop()])
          this.phase = 'error'; this.error = stopped[0].status === 'rejected' ? 'shutdown' : 'storage'
          throw new Error('IM enabled choice could not be saved')
        }
        this.enabled = true
      }
      return this.snapshot()
    })
  }

  /** Probe the saved credentials without admitting tasks.
   * @param options - Optional in-lock authorization hook for the exact configured App ID.
   * @returns Completion after the authenticated probe is closed.
   */
  test(options?: ImListenerAuthorizationOptions): Promise<ImSnapshot> {
    return this.mutate(async () => {
      const targetConfig = this.config
      if (targetConfig !== null) {
        await options?.authorizeAppId?.(targetConfig.appId)
      }
      if (this.connection) throw new Error('Turn off IM before testing its connection')
      this.assertNoActivePairing('test')
      if (targetConfig === null) throw new Error('IM credentials are not configured')
      await this.connect(true, targetConfig)
      await this.stop()
      return this.snapshot()
    })
  }

  /**
   * Open a temporary authenticated pairing listener with a short-lived single-use challenge code.
   * Preserves existing saved configuration and credentials until explicit confirmation.
   * @param input - Platform app credentials and optional expected private chat ID.
   * @param options - Optional in-lock authorization hook for the exact parsed pairing App ID.
   * @returns Snapshot containing the active listening attempt and copyable challenge code.
   */
  beginPairing(input: BeginPairingInput, options?: ImListenerAuthorizationOptions): Promise<ImSnapshot> {
    return this.mutate(async () => {
      const parsed = beginPairingInputSchema.parse(input)
      await options?.authorizeAppId?.(parsed.appId)
      if (this.enabled || this.connection !== undefined) {
        throw new Error('Turn off IM before pairing this channel')
      }
      this.enforcePairingExpiry()
      if (this.pairing?.error === 'shutdown' && this.pairing.transport !== undefined) {
        throw new Error('Previous IM pairing listener did not close; retry cancelling pairing first')
      }
      const suppliedSecret = parsed.secret.trim()
      const expectedChatId = parsed.expectedChatId?.trim() || null
      let transportSecret: string
      let pendingSecret: string | null = null
      let usingStoredSecret = false
      let storedSecretRef: string | null = null
      if (suppliedSecret !== '') {
        transportSecret = suppliedSecret
        pendingSecret = suppliedSecret
      } else {
        const sameSavedApp = this.config !== null && this.config.appId === parsed.appId
        const activeRef = this.secretRef
        const stored = sameSavedApp && await this.owner.hasSecret(this.channel, activeRef)
          ? await this.owner.getSecret(this.channel, activeRef)
          : undefined
        if (!stored) {
          throw new Error('Enter the app secret for this app before generating a pairing code')
        }
        transportSecret = stored
        usingStoredSecret = true
        storedSecretRef = activeRef
      }

      if (this.pairing !== undefined) {
        await this.cancelPairingInternal(this.pairing)
      }

      const expiresAtMs = this.now() + this.pairingTimeoutMs
      const attempt: ActivePairing = {
        attemptId: randomUUID(),
        status: 'listening',
        appId: parsed.appId,
        expectedChatId,
        domain: this.channel === 'feishu' ? parsed.domain : undefined,
        code: generatePairingCode(),
        expiresAtMs,
        expiresAt: new Date(expiresAtMs).toISOString(),
        detected: null,
        error: null,
        pendingSecret,
        usingStoredSecret,
        storedSecretRef,
        transport: undefined,
        timer: undefined,
        closing: undefined,
      }
      this.pairing = attempt

      let candidate: ImConnection | undefined
      try {
        candidate = attempt.domain !== undefined
          ? await this.owner.createPairing(
            this.channel,
            attempt.appId,
            transportSecret,
            (event) => { this.handlePairingMessage(attempt, event) },
            attempt.domain,
          )
          : await this.owner.createPairing(
            this.channel,
            attempt.appId,
            transportSecret,
            (event) => { this.handlePairingMessage(attempt, event) },
          )
        attempt.transport = candidate
        if (this.isPairingClosing(attempt)) {
          throw new Error('IM pairing attempt is closing')
        }
        await candidate.start()
        if (this.isPairingClosing(attempt)) {
          throw new Error('IM pairing attempt is closing')
        }
        // Keep the expiry deadline active for both listening and matched-unconfirmed attempts.
        if (attempt.status === 'listening' || attempt.status === 'matched') {
          const remaining = attempt.expiresAtMs - this.now()
          if (remaining <= 0) {
            this.transitionPairingExpired(attempt)
          } else {
            attempt.timer = setTimeout(() => {
              this.transitionPairingExpired(attempt)
            }, remaining)
          }
        }
        return await this.snapshot()
      } catch (_error) {
        this.clearPairingTimer(attempt)
        const disposed = this.disposed
        attempt.status = disposed ? 'cancelled' : 'failed'
        attempt.code = null
        attempt.pendingSecret = null
        attempt.detected = null
        attempt.error = disposed ? null : 'startup'
        let shutdownFailed = false
        if (candidate !== undefined) {
          try {
            await this.teardownPairingTransport(attempt)
          } catch (_cleanupError) {
            shutdownFailed = true
          }
        }
        if (shutdownFailed) {
          throw new Error('IM pairing shutdown failed')
        }
        if (disposed) {
          throw new Error('IM settings are closed')
        }
        // Never leak raw SDK error details or credentials to the page.
        throw new Error('IM pairing connection failed; check app credentials, permissions and network')
      }
    })
  }

  /**
   * Cancel the active pairing attempt, closing its transient transport and preserving saved settings.
   * @param attemptId - Optional expected attempt ID; mismatches are rejected to prevent stale UI cancellations.
   * @returns Redacted status with the settled cancelled pairing state.
   */
  cancelPairing(attemptId?: string): Promise<ImSnapshot> {
    return this.mutate(async () => {
      const checkedAttemptId = attemptId === undefined ? undefined : z.uuid().parse(attemptId)
      this.enforcePairingExpiry()
      if (checkedAttemptId !== undefined && this.pairing?.attemptId !== checkedAttemptId) {
        throw new Error('Pairing attempt is no longer active')
      }
      if (this.pairing !== undefined) {
        await this.cancelPairingInternal(this.pairing)
      }
      return this.snapshot()
    })
  }

  /**
   * Explicitly confirm and save a matched pairing attempt using server-derived platform identity.
   * Saves the binding OFF; the operator still enables the channel explicitly.
   * @param input - Matched attempt ID and local workspace/provider/model execution settings.
   * @returns Saved, disabled status with the consumed pairing state cleared.
   */
  confirmPairing(input: ConfirmPairingInput): Promise<ImSnapshot> {
    return this.mutate(async () => {
      const parsed = confirmPairingInputSchema.parse(input)
      if (this.enabled || this.connection !== undefined) {
        throw new Error('Turn off IM before saving a paired connection')
      }

      const precheck = this.admitMatchedPairing(parsed.attemptId)
      await this.teardownPairingTransport(precheck.attempt)

      const afterTeardown = this.admitMatchedPairing(parsed.attemptId)
      const config = await this.owner.validate(connectionConfigSchema.parse({
        appId: afterTeardown.detected.appId,
        tenantId: afterTeardown.detected.tenantId,
        chatId: afterTeardown.detected.chatId,
        senderId: afterTeardown.detected.senderId,
        cwd: parsed.cwd,
        provider: parsed.provider,
        model: parsed.model,
        ...(afterTeardown.attempt.domain === 'lark' ? { domain: 'lark' as const } : {}),
      }))

      // Single confirmation admission point before any durable credential or settings writes.
      const admitted = this.admitMatchedPairing(parsed.attemptId)
      const newSecret = admitted.attempt.pendingSecret
      const previousSecretRef = this.secretRef
      if (
        newSecret === null
        && (
          !admitted.attempt.usingStoredSecret
          || this.config === null
          || this.config.appId !== config.appId
          || previousSecretRef !== admitted.attempt.storedSecretRef
          || !await this.owner.hasSecret(this.channel, previousSecretRef)
        )
      ) {
        throw new Error('IM app secret is missing')
      }
      this.admitMatchedPairing(parsed.attemptId)

      const nextGeneration = parseCardGeneration(randomUUID())
      const stagedSecretRef = newSecret !== null ? this.createSecretRef() : null
      if (stagedSecretRef !== null && newSecret !== null) {
        try {
          await this.owner.setSecret(this.channel, newSecret, stagedSecretRef)
        } catch (_error) {
          this.phase = 'error'; this.error = 'storage'
          throw new Error('IM credentials could not be saved')
        }
        // Re-check admission after async staging before publishing the new reference.
        try {
          this.admitMatchedPairing(parsed.attemptId)
        } catch (admissionError) {
          await this.owner.deleteSecret(this.channel, stagedSecretRef).catch(() => undefined)
          throw admissionError
        }
      }

      const nextSecretRef = stagedSecretRef ?? previousSecretRef
      // One atomic publication point: write OFF config plus opaque credential reference.
      try { await this.persist(config, false, nextGeneration, nextSecretRef) }
      catch (_error) {
        if (stagedSecretRef !== null) {
          await this.owner.deleteSecret(this.channel, stagedSecretRef).catch(() => undefined)
        }
        this.phase = 'error'; this.error = 'storage'
        throw new Error('IM settings could not be saved')
      }

      this.config = config
      this.generation = nextGeneration
      this.secretRef = nextSecretRef
      this.enabled = false
      this.phase = 'off'
      this.error = null
      this.clearPairingTimer(admitted.attempt)
      admitted.attempt.pendingSecret = null
      admitted.attempt.code = null
      admitted.attempt.detected = null
      this.pairing = undefined
      if (stagedSecretRef !== null && previousSecretRef !== null && previousSecretRef !== stagedSecretRef) {
        await this.owner.deleteSecret(this.channel, previousSecretRef).catch(() => undefined)
      }
      return this.snapshot()
    })
  }

  /**
   * Reserve a new Feishu/Lark QR onboarding attempt before starting lock-free `registerApp` polling.
   * Blocks creating a second app while a pending app exists unless `repairPendingApp` is true.
   * @param input - Validated local execution settings and optional repair flag.
   * @returns Attempt metadata and abort signal for the lock-free poll.
   */
  prepareFeishuQrAttempt(input: BeginFeishuQrInput = {}): Promise<PreparedFeishuQrAttempt> {
    return this.mutate(async () => {
      if (this.channel !== 'feishu') throw new Error('QR onboarding is only supported for Feishu')
      const parsed = beginFeishuQrInputSchema.parse(input)
      this.enforcePairingExpiry()
      if (this.pairing?.status === 'listening' || this.pairing?.transport !== undefined) {
        throw new FeishuQrConflictError('pairing-active', 'Cancel active IM pairing before starting Feishu QR onboarding')
      }
      if (this.activeQr?.status === 'polling') {
        throw new FeishuQrConflictError('pairing-active', 'A Feishu QR onboarding scan is already in progress')
      }
      const repair = parsed.repairPendingApp === true
      if (repair) {
        if (this.pendingFeishu === null) {
          throw new Error('No pending Feishu app is waiting for permission repair')
        }
      } else if (this.pendingFeishu !== null) {
        throw new FeishuQrConflictError(
          'pending-exists',
          'A pending Feishu app is waiting for activation; retry or discard it before creating another app',
        )
      }
      await this.teardownAwaitingDmListener()
      let targetCwd = parsed.cwd ?? this.pendingFeishu?.cwd
      if (targetCwd === undefined) {
        targetCwd = join(this.directory, 'workspaces', 'feishu')
        await mkdir(targetCwd, { recursive: true, mode: 0o700 })
        if (process.platform !== 'win32') await chmod(targetCwd, 0o700)
      }
      const validated = await this.owner.validate(connectionConfigSchema.parse({
        appId: this.pendingFeishu?.appId ?? 'qr-preflight-placeholder',
        tenantId: 'qr-preflight-placeholder',
        chatId: 'qr-preflight-placeholder',
        senderId: 'qr-preflight-placeholder',
        cwd: targetCwd,
        provider: parsed.provider ?? this.pendingFeishu?.provider ?? 'deepseek-official',
        model: parsed.model ?? this.pendingFeishu?.model ?? 'deepseek-chat',
      }))
      const attemptId = randomUUID()
      const abortController = new AbortController()
      this.activeQr = {
        attemptId,
        status: 'polling',
        qrUrl: null,
        expiresAt: null,
        domain: repair && this.pendingFeishu !== null ? this.pendingFeishu.domain : 'feishu',
        appId: repair && this.pendingFeishu !== null ? this.pendingFeishu.appId : null,
        botName: repair && this.pendingFeishu !== null ? this.pendingFeishu.botName : null,
        pairingCode: null,
        missingScopes: repair && this.pendingFeishu !== null ? [...this.pendingFeishu.missingScopes] : [],
        ungrantedRequestedScopes: repair && this.pendingFeishu !== null ? [...this.pendingFeishu.ungrantedRequestedScopes] : [],
        cancelledMayHaveCreatedApp: false,
        error: null,
        qrShown: false,
        abortController,
        cwd: validated.cwd,
        provider: validated.provider,
        model: validated.model,
        repairPendingApp: repair,
      }
      return {
        attemptId,
        signal: abortController.signal,
        repairAppId: repair && this.pendingFeishu !== null ? this.pendingFeishu.appId : undefined,
        appName: parsed.appName,
      }
    })
  }

  /**
   * Update an in-flight QR poll's displayed URL, expiry, or regional brand without blocking the mutation queue.
   * @param attemptId - Active QR attempt identifier.
   * @param update - Newly observed QR URL, expiry duration, or detected Lark domain switch.
   */
  updateFeishuQrPrompt(
    attemptId: string,
    update: { readonly qrUrl?: string; readonly expireInSeconds?: number; readonly domain?: FeishuDomain },
  ): void {
    const active = this.activeQr
    if (active === undefined || active.attemptId !== attemptId || active.status !== 'polling') return
    if (update.qrUrl !== undefined) {
      active.qrUrl = update.qrUrl
      active.qrShown = true
    }
    if (update.expireInSeconds !== undefined) {
      active.expiresAt = new Date(this.now() + update.expireInSeconds * 1000).toISOString()
    }
    if (update.domain !== undefined) {
      active.domain = update.domain
    }
  }

  /**
   * Record terminal failure, expiry, or cancellation of a lock-free QR poll attempt.
   * @param attemptId - Active QR attempt identifier.
   * @param outcome - Terminal failure category.
   * @returns Updated channel snapshot.
   */
  settleFeishuQrFailure(
    attemptId: string,
    outcome: 'cancelled' | 'expired' | 'network' | 'rejected',
  ): Promise<ImSnapshot> {
    return this.mutate(async () => {
      const active = this.activeQr
      if (active === undefined || active.attemptId !== attemptId || active.status !== 'polling') {
        return this.snapshot()
      }
      active.qrUrl = null
      active.expiresAt = null
      if (outcome === 'cancelled') {
        active.status = 'cancelled'
        active.error = null
        active.cancelledMayHaveCreatedApp = active.qrShown
      } else if (outcome === 'expired') {
        active.status = 'expired'
        active.error = null
        active.cancelledMayHaveCreatedApp = false
      } else if (outcome === 'rejected') {
        active.status = 'failed'
        active.error = 'rejected'
        active.cancelledMayHaveCreatedApp = false
      } else {
        active.status = 'failed'
        active.error = 'network'
        active.cancelledMayHaveCreatedApp = active.qrShown
      }
      return this.snapshot()
    })
  }

  /**
   * Commit a completed `registerApp` result to `feishu-pending.json` and run crash-safe 5-step promotion.
   * @param attemptId - QR attempt identifier from `prepareFeishuQrAttempt`.
   * @param result - Raw credentials and optional user info resolved by `registerApp`.
   * @param options - In-lock authorization hook and fallback DM completion callback.
   * @returns Updated redacted channel snapshot.
   */
  commitFeishuQrRegistration(
    attemptId: string,
    result: FeishuRegisterAppResult,
    options?: ImListenerAuthorizationOptions,
  ): Promise<ImSnapshot> {
    return this.mutate(async () => {
      const active = this.activeQr
      if (active === undefined || active.attemptId !== attemptId || active.status !== 'polling') {
        return this.snapshot()
      }
      const appId = result.client_id.trim()
      const appSecret = result.client_secret.trim()
      if (appId === '' || appSecret === '') {
        active.status = 'failed'
        active.error = 'rejected'
        active.qrUrl = null
        return this.snapshot()
      }
      if (active.repairPendingApp) {
        if (this.pendingFeishu === null || this.pendingFeishu.appId !== appId) {
          active.status = 'failed'
          active.error = 'rejected'
          active.qrUrl = null
          return this.snapshot()
        }
      }
      await options?.authorizeAppId?.(appId)
      const domain: FeishuDomain = result.user_info?.tenant_brand === 'lark' || active.domain === 'lark'
        ? 'lark'
        : 'feishu'
      const nextSecretRef = this.createSecretRef()
      try {
        await this.owner.setSecret(this.channel, appSecret, nextSecretRef)
      } catch (_error) {
        active.status = 'failed'
        active.error = 'storage'
        active.qrUrl = null
        return this.snapshot()
      }
      const previousPending = active.repairPendingApp ? this.pendingFeishu : null
      const ownerOpenId = result.user_info?.open_id?.trim() || previousPending?.ownerOpenId || null
      const staged: FeishuPendingRecord = {
        schemaVersion: 1,
        attemptId,
        promotionStage: 'staged',
        appId,
        secretRef: nextSecretRef,
        domain,
        cwd: active.cwd,
        provider: active.provider,
        model: active.model,
        ownerOpenId,
        chatId: previousPending?.chatId ?? null,
        tenantId: previousPending?.tenantId ?? null,
        botName: previousPending?.botName ?? null,
        welcomeUuid: previousPending?.welcomeUuid ?? `qr-${randomUUID()}`,
        missingScopes: [],
        ungrantedRequestedScopes: [],
        previousStoredRecord: null,
        updatedAt: new Date(this.now()).toISOString(),
      }
      try {
        await writeFeishuPending(this.directory, staged)
      } catch (_error) {
        await this.owner.deleteSecret(this.channel, nextSecretRef).catch(() => undefined)
        active.status = 'failed'
        active.error = 'storage'
        active.qrUrl = null
        return this.snapshot()
      }
      if (previousPending !== null && previousPending.secretRef !== nextSecretRef && previousPending.secretRef !== this.secretRef) {
        await this.owner.deleteSecret(this.channel, previousPending.secretRef).catch(() => undefined)
      }
      this.pendingFeishu = staged
      active.status = 'activating'
      active.qrUrl = null
      active.expiresAt = null
      active.domain = domain
      active.appId = appId
      return this.activatePendingFeishuLocked(options)
    })
  }

  /**
   * Retry activating an already-staged `feishu-pending.json` app without creating a new Feishu app.
   * @param overrides - Optional updated execution settings (`cwd`, `provider`, `model`).
   * @param options - In-lock authorization hook and fallback DM completion callback.
   * @returns Updated redacted channel snapshot.
   */
  retryFeishuPendingActivation(
    overrides: RetryFeishuPendingInput = {},
    options?: ImListenerAuthorizationOptions,
  ): Promise<ImSnapshot> {
    return this.mutate(async () => {
      if (this.channel !== 'feishu') throw new Error('QR onboarding is only supported for Feishu')
      if (this.pendingFeishu === null) throw new Error('No pending Feishu app is waiting for activation')
      const parsed = retryFeishuPendingInputSchema.parse(overrides)
      if (this.activeQr?.status === 'polling') {
        throw new FeishuQrConflictError('pairing-active', 'Cancel the active Feishu QR scan before retrying pending activation')
      }
      const nextCwd = parsed.cwd ?? this.pendingFeishu.cwd
      const nextProvider = parsed.provider ?? this.pendingFeishu.provider
      const nextModel = parsed.model ?? this.pendingFeishu.model
      const validated = await this.owner.validate(connectionConfigSchema.parse({
        appId: this.pendingFeishu.appId,
        tenantId: this.pendingFeishu.tenantId ?? 'qr-preflight-placeholder',
        chatId: this.pendingFeishu.chatId ?? 'qr-preflight-placeholder',
        senderId: this.pendingFeishu.ownerOpenId ?? 'qr-preflight-placeholder',
        cwd: nextCwd,
        provider: nextProvider,
        model: nextModel,
      }))
      const updated: FeishuPendingRecord = {
        ...this.pendingFeishu,
        cwd: validated.cwd,
        provider: validated.provider,
        model: validated.model,
        updatedAt: new Date(this.now()).toISOString(),
      }
      await writeFeishuPending(this.directory, updated)
      this.pendingFeishu = updated
      this.activeQr = {
        attemptId: updated.attemptId,
        status: 'activating',
        qrUrl: null,
        expiresAt: null,
        domain: updated.domain,
        appId: updated.appId,
        botName: updated.botName,
        pairingCode: null,
        missingScopes: [...updated.missingScopes],
        ungrantedRequestedScopes: [...updated.ungrantedRequestedScopes],
        cancelledMayHaveCreatedApp: false,
        error: null,
        qrShown: false,
        abortController: new AbortController(),
        cwd: updated.cwd,
        provider: updated.provider,
        model: updated.model,
        repairPendingApp: false,
      }
      return this.activatePendingFeishuLocked(options)
    })
  }

  /**
   * Finish promoting a pending app after its fallback owner-filtered `p2p` DM listener captured identity.
   * @param attemptId - Pending QR attempt identifier.
   * @param options - In-lock authorization hook.
   * @returns Updated redacted channel snapshot.
   */
  completeFeishuPendingFirstDm(
    attemptId: string,
    options?: ImListenerAuthorizationOptions,
  ): Promise<ImSnapshot> {
    return this.mutate(async () => {
      const listener = this.awaitingDm
      if (listener === undefined || listener.attemptId !== attemptId || listener.detected === null || this.pendingFeishu === null) {
        return this.snapshot()
      }
      const captured = listener.detected
      await this.teardownAwaitingDmListener()
      const updated: FeishuPendingRecord = {
        ...this.pendingFeishu,
        ownerOpenId: captured.ownerOpenId,
        chatId: captured.chatId,
        tenantId: captured.tenantId,
        updatedAt: new Date(this.now()).toISOString(),
      }
      await writeFeishuPending(this.directory, updated)
      this.pendingFeishu = updated
      return this.activatePendingFeishuLocked(options)
    })
  }

  /**
   * Cancel an active Feishu QR poll (aborting immediately outside the mutation queue) or fallback DM listener.
   * Preserves any existing `feishu.json` and any already-staged `feishu-pending.json`.
   * @param attemptId - Optional expected attempt ID; mismatches are rejected.
   * @returns Updated redacted channel snapshot.
   */
  cancelFeishuQr(attemptId?: string): Promise<ImSnapshot> {
    const checkedAttemptId = attemptId === undefined ? undefined : z.uuid().parse(attemptId)
    if (this.activeQr !== undefined && (checkedAttemptId === undefined || this.activeQr.attemptId === checkedAttemptId)) {
      this.activeQr.abortController.abort()
    }
    return this.mutate(async () => {
      if (
        checkedAttemptId !== undefined
        && this.activeQr?.attemptId !== checkedAttemptId
        && this.pendingFeishu?.attemptId !== checkedAttemptId
      ) {
        throw new Error('Feishu QR attempt is no longer active')
      }
      await this.teardownAwaitingDmListener()
      if (this.activeQr !== undefined && (this.activeQr.status === 'polling' || this.activeQr.status === 'awaiting_first_dm')) {
        this.activeQr.status = 'cancelled'
        this.activeQr.qrUrl = null
        this.activeQr.expiresAt = null
        this.activeQr.pairingCode = null
        this.activeQr.error = null
        this.activeQr.cancelledMayHaveCreatedApp = this.activeQr.qrShown
      }
      return this.snapshot()
    })
  }

  /**
   * Discard a staged `feishu-pending.json` app without affecting any active `feishu.json` or shared secret.
   * @returns Updated redacted channel snapshot.
   */
  discardFeishuPending(): Promise<ImSnapshot> {
    if (this.activeQr?.status === 'polling') {
      this.activeQr.abortController.abort()
    }
    return this.mutate(async () => {
      await this.teardownAwaitingDmListener()
      const pending = this.pendingFeishu
      if (pending !== null) {
        await removeFeishuPending(this.directory)
        if (pending.secretRef !== this.secretRef) {
          await this.owner.deleteSecret(this.channel, pending.secretRef).catch(() => undefined)
        }
        this.pendingFeishu = null
      }
      this.activeQr = undefined
      return this.snapshot()
    })
  }

  private async activatePendingFeishuLocked(options?: ImListenerAuthorizationOptions): Promise<ImSnapshot> {
    let pending = this.pendingFeishu
    if (pending === null) return this.snapshot()
    const syncActiveQr = (patch: Partial<Pick<ActiveFeishuQr, 'status' | 'botName' | 'pairingCode' | 'missingScopes' | 'ungrantedRequestedScopes' | 'error'>>) => {
      if (this.activeQr !== undefined) {
        Object.assign(this.activeQr, patch)
      }
    }
    await options?.authorizeAppId?.(pending.appId)
    const secret = await this.owner.getSecret(this.channel, pending.secretRef)
    if (!secret) {
      syncActiveQr({ status: 'failed', error: 'storage' })
      return this.snapshot()
    }
    // Step 1: Probe /bot/v3/info, /application/v6/scopes, and optional open_id welcome DM.
    if (this.owner.probeFeishuQr !== undefined) {
      try {
        const probe = await this.owner.probeFeishuQr({
          appId: pending.appId,
          appSecret: secret,
          domain: pending.domain,
          ownerOpenId: pending.ownerOpenId,
          existingChatId: pending.chatId,
          existingTenantId: pending.tenantId,
          welcomeUuid: pending.welcomeUuid,
        })
        pending = {
          ...pending,
          botName: probe.botName ?? pending.botName,
          missingScopes: [...probe.missingScopes],
          ungrantedRequestedScopes: [...probe.ungrantedRequestedScopes],
          chatId: probe.chatId ?? pending.chatId,
          tenantId: probe.tenantId ?? pending.tenantId,
          updatedAt: new Date(this.now()).toISOString(),
        }
        await writeFeishuPending(this.directory, pending)
        this.pendingFeishu = pending
        syncActiveQr({
          botName: pending.botName,
          missingScopes: [...pending.missingScopes],
          ungrantedRequestedScopes: [...pending.ungrantedRequestedScopes],
        })
      } catch (_probeError) {
        syncActiveQr({ status: 'failed', error: 'network' })
        return this.snapshot()
      }
    }
    if (pending.missingScopes.length > 0) {
      syncActiveQr({ status: 'scope_missing', error: 'scope_missing' })
      return this.snapshot()
    }
    if (pending.chatId === null || pending.tenantId === null || pending.ownerOpenId === null) {
      const pairingCode = pending.ownerOpenId === null ? generatePairingCode() : null
      const started = await this.startAwaitingFirstDmListener(pending, secret, pairingCode, options)
      if (!started) {
        syncActiveQr({ status: 'failed', error: 'startup' })
        return this.snapshot()
      }
      syncActiveQr({ status: 'awaiting_first_dm', pairingCode, error: null })
      return this.snapshot()
    }
    // Step 2: Persist previousStoredRecord + promotionStage: 'switching' on disk, then stop old runtime.
    const previousStoredRecord: PreviousStoredRecord | null = this.config === null
      ? null
      : {
        config: normalizePersistedConnectionConfig(this.config),
        enabled: this.enabled,
        generation: this.generation,
        secretRef: this.secretRef,
      }
    const switchingPending: FeishuPendingRecord = {
      ...pending,
      promotionStage: 'switching',
      previousStoredRecord,
      updatedAt: new Date(this.now()).toISOString(),
    }
    await writeFeishuPending(this.directory, switchingPending)
    this.pendingFeishu = switchingPending
    try {
      await this.stop()
    } catch (_stopError) {
      const revertedPending: FeishuPendingRecord = {
        ...switchingPending,
        promotionStage: 'staged',
        previousStoredRecord: null,
        updatedAt: new Date(this.now()).toISOString(),
      }
      await writeFeishuPending(this.directory, revertedPending)
      this.pendingFeishu = revertedPending
      syncActiveQr({ status: 'failed', error: 'startup' })
      return this.snapshot()
    }
    // Step 3: Write new feishu.json pointing to pending.secretRef with enabled: false.
    const nextGeneration = parseCardGeneration(randomUUID())
    const newConfig = normalizePersistedConnectionConfig({
      appId: pending.appId,
      tenantId: pending.tenantId,
      chatId: pending.chatId,
      senderId: pending.ownerOpenId,
      cwd: pending.cwd,
      provider: pending.provider,
      model: pending.model,
      ...(pending.domain === 'lark' ? { domain: 'lark' as const } : {}),
    })
    try {
      await this.persist(newConfig, false, nextGeneration, pending.secretRef)
    } catch (_writeError) {
      await this.rollbackSwitchingFeishu(switchingPending, previousStoredRecord)
      syncActiveQr({ status: 'failed', error: 'storage' })
      return this.snapshot()
    }
    this.config = newConfig
    this.secretRef = pending.secretRef
    this.generation = nextGeneration
    this.enabled = false
    // Step 4: Start new runtime; only after start() resolves write enabled: true.
    try {
      await this.connect(false, newConfig)
      await this.persist(newConfig, true, nextGeneration, pending.secretRef)
      this.enabled = true
    } catch (_startError) {
      await this.stop().catch(() => undefined)
      await this.rollbackSwitchingFeishu(switchingPending, previousStoredRecord)
      syncActiveQr({ status: 'failed', error: 'startup' })
      return this.snapshot()
    }
    // Step 5: Remove feishu-pending.json and delete previousStoredRecord.secretRef only if distinct.
    await removeFeishuPending(this.directory)
    this.pendingFeishu = null
    this.activeQr = undefined
    const priorSecretRef = previousStoredRecord?.secretRef ?? null
    if (priorSecretRef !== null && priorSecretRef !== pending.secretRef) {
      await this.owner.deleteSecret(this.channel, priorSecretRef).catch(() => undefined)
    }
    return this.snapshot()
  }

  private async rollbackSwitchingFeishu(
    switchingPending: FeishuPendingRecord,
    previousStoredRecord: PreviousStoredRecord | null,
  ): Promise<void> {
    if (previousStoredRecord !== null) {
      const priorGen = parseCardGeneration(previousStoredRecord.generation)
      await this.persist(previousStoredRecord.config, previousStoredRecord.enabled, priorGen, previousStoredRecord.secretRef)
      this.config = previousStoredRecord.config
      this.secretRef = previousStoredRecord.secretRef
      this.generation = priorGen
      this.enabled = previousStoredRecord.enabled
      if (previousStoredRecord.enabled) {
        try {
          await this.connect(false, previousStoredRecord.config)
        } catch (_reconnectError) {
          this.phase = 'error'
          this.error = 'startup'
        }
      } else {
        this.phase = 'off'
        this.error = null
      }
    } else {
      await this.unlinkSavedFile()
      this.config = null
      this.secretRef = null
      this.enabled = false
      this.phase = 'off'
      this.error = null
    }
    const stagedAgain: FeishuPendingRecord = {
      ...switchingPending,
      promotionStage: 'staged',
      previousStoredRecord: null,
      updatedAt: new Date(this.now()).toISOString(),
    }
    await writeFeishuPending(this.directory, stagedAgain)
    this.pendingFeishu = stagedAgain
  }

  private async startAwaitingFirstDmListener(
    pending: FeishuPendingRecord,
    secret: string,
    pairingCode: string | null,
    options?: ImListenerAuthorizationOptions,
  ): Promise<boolean> {
    await this.teardownAwaitingDmListener()
    const listener: ActiveQrDmListener = {
      attemptId: pending.attemptId,
      appId: pending.appId,
      ownerOpenId: pending.ownerOpenId,
      pairingCode,
      matched: false,
      detected: null,
      transport: undefined,
      closing: undefined,
    }
    this.awaitingDm = listener
    let candidate: ImConnection | undefined
    try {
      candidate = await this.owner.createPairing(
        this.channel,
        pending.appId,
        secret,
        (event) => { this.handleQrFallbackDm(listener, event, options) },
        pending.domain,
      )
      listener.transport = candidate
      if (this.isDisposed() || this.awaitingDm !== listener) throw new Error('QR DM listener cancelled')
      await candidate.start()
      if (this.isDisposed() || this.awaitingDm !== listener) throw new Error('QR DM listener cancelled')
      return true
    } catch (_error) {
      if (candidate !== undefined) {
        await candidate.close().catch(() => undefined)
      }
      if (this.awaitingDm === listener) this.awaitingDm = undefined
      return false
    }
  }

  private handleQrFallbackDm(
    listener: ActiveQrDmListener,
    event: IncomingImMessage,
    options?: ImListenerAuthorizationOptions,
  ): void {
    if (this.disposed || this.awaitingDm !== listener || listener.matched) return
    if (event.provider !== 'feishu' || event.chatType !== 'p2p' || event.appId !== listener.appId) return
    const tenantId = event.tenantId.trim()
    const chatId = event.chatId.trim()
    const senderOpenId = event.senderIds?.open_id?.trim() || event.senderId.trim()
    if (!tenantId || !chatId || !senderOpenId) return
    if (listener.ownerOpenId !== null) {
      if (senderOpenId !== listener.ownerOpenId) return
    } else if (listener.pairingCode === null || !constantTimeEquals(event.text.trim(), listener.pairingCode)) {
      return
    }
    listener.matched = true
    listener.detected = { ownerOpenId: senderOpenId, chatId, tenantId }
    void this.closeAwaitingDmTransport(listener).catch(() => undefined)
    options?.onAwaitingFirstDmCaptured?.(listener.attemptId)
  }

  private async closeAwaitingDmTransport(listener: ActiveQrDmListener): Promise<void> {
    if (listener.closing !== undefined) {
      await listener.closing
      return
    }
    const transport = listener.transport
    if (transport === undefined) return
    const run = (async () => {
      try {
        await transport.close()
      } finally {
        listener.transport = undefined
        listener.closing = undefined
      }
    })()
    listener.closing = run
    await run
  }

  private async teardownAwaitingDmListener(): Promise<void> {
    const listener = this.awaitingDm
    if (listener === undefined) return
    try {
      await this.closeAwaitingDmTransport(listener)
    } finally {
      if (this.awaitingDm === listener) this.awaitingDm = undefined
    }
  }

  private projectFeishuQr(): FeishuQrState | undefined {
    const active = this.activeQr
    if (active !== undefined) {
      return {
        attemptId: active.attemptId,
        status: active.status,
        qrUrl: active.qrUrl,
        expiresAt: active.expiresAt,
        domain: active.domain,
        appId: active.appId,
        botName: active.botName,
        pairingCode: active.pairingCode,
        missingScopes: [...active.missingScopes],
        ungrantedRequestedScopes: [...active.ungrantedRequestedScopes],
        cancelledMayHaveCreatedApp: active.cancelledMayHaveCreatedApp,
        error: active.error,
      }
    }
    const pending = this.pendingFeishu
    if (pending === null) return undefined
    const status: FeishuQrState['status'] = pending.missingScopes.length > 0
      ? 'scope_missing'
      : this.awaitingDm !== undefined
        ? 'awaiting_first_dm'
        : 'failed'
    return {
      attemptId: pending.attemptId,
      status,
      qrUrl: null,
      expiresAt: null,
      domain: pending.domain,
      appId: pending.appId,
      botName: pending.botName,
      pairingCode: this.awaitingDm?.pairingCode ?? null,
      missingScopes: [...pending.missingScopes],
      ungrantedRequestedScopes: [...pending.ungrantedRequestedScopes],
      cancelledMayHaveCreatedApp: false,
      error: status === 'scope_missing' ? 'scope_missing' : status === 'awaiting_first_dm' ? null : 'startup',
    }
  }

  private isDisposed(): boolean {
    return this.disposed
  }

  private async unlinkSavedFile(): Promise<void> {
    try {
      await unlink(this.file())
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return
      throw error
    }
  }

  /** Stop new transactions before awaiting queued work and runtime disposal.
   * @returns Quiescence of queued mutations, pairing transport, and owned connection.
   */
  async close(): Promise<void> {
    this.disposed = true
    this.activeQr?.abortController.abort()
    const activePairing = this.pairing
    if (activePairing !== undefined) {
      this.clearPairingTimer(activePairing)
      activePairing.code = null
      activePairing.pendingSecret = null
      activePairing.detected = null
    }
    const stopping = this.connection ? this.stop() : Promise.resolve()
    const stoppingPairing = activePairing ? this.teardownPairingTransport(activePairing) : Promise.resolve()
    const stoppingQrDm = this.teardownAwaitingDmListener()
    const results = await Promise.allSettled([this.tail, stopping, stoppingPairing, stoppingQrDm])
    if (results[1].status === 'rejected' || results[2].status === 'rejected') {
      throw new Error('IM shutdown failed')
    }
    await this.stop()
    await this.teardownAwaitingDmListener().catch(() => undefined)
    if (this.pairing !== undefined) {
      this.clearPairingTimer(this.pairing)
      this.pairing.code = null
      this.pairing.pendingSecret = null
      this.pairing.detected = null
      try {
        await this.teardownPairingTransport(this.pairing)
      } catch (_error) {
        throw new Error('IM shutdown failed')
      }
      this.pairing = undefined
    }
  }

  /** Read cards only while the saved connection is enabled and online.
   * @returns The current authorized card channel, or undefined while unavailable.
   */
  cards(): CardChannel | undefined {
    return this.enabled && !this.disposed && this.connection?.isConnected() ? this.connection.cards : undefined
  }

  private isPairingClosing(attempt: ActivePairing): boolean {
    return this.disposed || this.pairing !== attempt
  }

  private enforcePairingExpiry(): void {
    const attempt = this.pairing
    if (attempt === undefined) return
    if ((attempt.status === 'listening' || attempt.status === 'matched') && this.now() >= attempt.expiresAtMs) {
      this.transitionPairingExpired(attempt)
    }
  }

  private admitMatchedPairing(attemptId: string): {
    readonly attempt: ActivePairing
    readonly detected: ImPairingIdentity
  } {
    if (this.disposed) throw new Error('IM settings are closed')
    this.enforcePairingExpiry()
    const attempt = this.pairing
    if (attempt === undefined || attempt.attemptId !== attemptId) {
      throw new Error('Pairing attempt is stale or does not match')
    }
    if (attempt.status === 'expired') {
      throw new Error('Pairing attempt has expired')
    }
    if (attempt.status !== 'matched' || attempt.detected === null) {
      throw new Error('No verified pairing identity is ready to confirm')
    }
    return { attempt, detected: { ...attempt.detected } }
  }

  private createSecretRef(): string {
    return `desktop-im/${this.channel}-${randomUUID()}`
  }

  private assertNoActivePairing(action: 'enable' | 'test'): void {
    this.enforcePairingExpiry()
    const attempt = this.pairing
    if (attempt === undefined) return
    if (attempt.error === 'shutdown' && attempt.transport !== undefined) {
      throw new Error(
        action === 'enable'
          ? 'Previous IM pairing listener did not close; retry cancelling pairing before enabling'
          : 'Previous IM pairing listener did not close; retry cancelling pairing before testing',
      )
    }
    if (attempt.status === 'listening' || attempt.transport !== undefined || attempt.closing !== undefined) {
      throw new Error(
        action === 'enable'
          ? 'Cancel active IM pairing before enabling this channel'
          : 'Cancel active IM pairing before testing its connection',
      )
    }
  }

  private projectPairing(attempt: ActivePairing): ImPairingState {
    return {
      attemptId: attempt.attemptId,
      status: attempt.status,
      appId: attempt.appId,
      expectedChatId: attempt.expectedChatId,
      code: attempt.status === 'listening' ? attempt.code : null,
      expiresAt: attempt.expiresAt,
      detected: attempt.status === 'matched' && attempt.detected !== null ? { ...attempt.detected } : null,
      error: attempt.error,
    }
  }

  private handlePairingMessage(attempt: ActivePairing, event: IncomingImMessage): void {
    if (this.disposed || this.pairing !== attempt || attempt.status !== 'listening' || attempt.code === null) {
      return
    }
    if (this.now() >= attempt.expiresAtMs) {
      this.transitionPairingExpired(attempt)
      return
    }
    if (event.provider !== this.channel || event.chatType !== 'p2p') return
    if (event.appId !== attempt.appId) return
    if (attempt.expectedChatId !== null && event.chatId !== attempt.expectedChatId) return

    const tenantId = event.tenantId.trim()
    const chatId = event.chatId.trim()
    const senderId = this.channel === 'feishu'
      ? (event.senderIds?.open_id?.trim() || event.senderId.trim())
      : event.senderId.trim()
    if (!tenantId || !chatId || !senderId) return

    const candidateText = event.text.trim()
    if (!constantTimeEquals(candidateText, attempt.code)) return

    // Consume synchronously so duplicate or replayed frames can never match twice,
    // while keeping the expiry timer armed until confirmPairing consumes or expires it.
    attempt.status = 'matched'
    attempt.code = null
    attempt.detected = {
      appId: attempt.appId,
      tenantId,
      chatId,
      senderId,
    }
    void this.teardownPairingTransport(attempt).catch(() => undefined)
  }

  private transitionPairingExpired(attempt: ActivePairing): void {
    if (this.pairing !== attempt || (attempt.status !== 'listening' && attempt.status !== 'matched')) return
    this.clearPairingTimer(attempt)
    attempt.status = 'expired'
    attempt.code = null
    attempt.pendingSecret = null
    attempt.detected = null
    void this.teardownPairingTransport(attempt).catch(() => undefined)
  }

  private async cancelPairingInternal(attempt: ActivePairing): Promise<void> {
    this.clearPairingTimer(attempt)
    attempt.status = 'cancelled'
    attempt.code = null
    attempt.pendingSecret = null
    attempt.detected = null
    await this.teardownPairingTransport(attempt)
  }

  private async clearPairing(): Promise<void> {
    const active = this.pairing
    if (active === undefined) return
    this.clearPairingTimer(active)
    active.code = null
    active.pendingSecret = null
    active.detected = null
    await this.teardownPairingTransport(active)
    this.pairing = undefined
  }

  private clearPairingTimer(attempt: ActivePairing): void {
    if (attempt.timer !== undefined) {
      clearTimeout(attempt.timer)
      attempt.timer = undefined
    }
  }

  private teardownPairingTransport(attempt: ActivePairing): Promise<void> {
    if (attempt.closing !== undefined) return attempt.closing
    const transport = attempt.transport
    if (transport === undefined) return Promise.resolve()
    const run = (async () => {
      try {
        await transport.close()
        attempt.transport = undefined
        if (attempt.error === 'shutdown') attempt.error = null
      } catch (_error) {
        attempt.error = 'shutdown'
        throw new Error('IM pairing shutdown failed')
      } finally {
        attempt.closing = undefined
      }
    })()
    attempt.closing = run
    return run
  }

  private file(): string { return join(this.directory, `${this.channel}.json`) }
  private async persist(
    config: ConnectionConfig,
    enabled: boolean,
    generation = this.generation,
    secretRef = this.secretRef,
  ): Promise<void> {
    const payload = {
      schemaVersion: 1 as const,
      config: normalizePersistedConnectionConfig(config),
      enabled,
      generation,
      ...(secretRef === null ? {} : { secretRef }),
    }
    await writeFileAtomic(this.file(), JSON.stringify(payload) + '\n', { mode: 0o600, dirMode: 0o700 })
  }
  private async disable(): Promise<void> {
    this.enabled = false
    this.generation = parseCardGeneration(randomUUID())
    // Stopping admission must not depend on a writable settings file.
    const results = await Promise.allSettled([
      this.stop(), this.config ? this.persist(this.config, false, this.generation, this.secretRef) : Promise.resolve(),
    ])
    if (results[0].status === 'rejected' || results[1].status === 'rejected') {
      this.phase = 'error'; this.error = results[0].status === 'rejected' ? 'shutdown' : 'storage'
      throw new Error(this.error === 'shutdown' ? 'IM shutdown failed' : 'IM disabled choice could not be saved')
    }
  }
  private async connect(test: boolean, targetConfig: ConnectionConfig): Promise<void> {
    if (!await this.owner.hasSecret(this.channel, this.secretRef)) {
      throw new Error('IM credentials are not configured')
    }
    this.phase = 'connecting'; this.error = null
    let candidate: ImConnection | undefined
    try {
      const config = await this.owner.validate(targetConfig)
      candidate = await this.owner.create(
        this.channel,
        config,
        () => { this.phase = 'error'; this.error = 'delivery' },
        test,
        this.generation,
        this.secretRef,
      )
      this.connection = candidate
      if (this.disposed) throw new Error('IM settings are closing')
      await candidate.start()
      this.phase = 'connected'
    } catch (_error) {
      this.phase = 'error'; this.error = 'startup'
      if (candidate) {
        try { await candidate.close(); this.connection = undefined }
        catch (_cleanupError) { this.error = 'shutdown' }
      }
      // SDK failures can include request headers; never return their raw diagnostics to the page.
      throw new Error('IM connection failed; check app credentials, permissions and network')
    }
  }
  private async stop(): Promise<void> {
    const connection = this.connection
    if (connection) {
      try { await connection.close() }
      catch (_error) { this.phase = 'error'; this.error = 'shutdown'; throw new Error('IM shutdown failed') }
      this.connection = undefined
    }
    this.phase = 'off'; this.error = null
  }
  private mutate<T>(operation: () => Promise<T>): Promise<T> {
    if (this.disposed) return Promise.reject(new Error('IM settings are closed'))
    const result = this.tail.then(() => { if (this.disposed) throw new Error('IM settings are closed'); return operation() })
    this.tail = result.catch(() => undefined)
    return result
  }
}
