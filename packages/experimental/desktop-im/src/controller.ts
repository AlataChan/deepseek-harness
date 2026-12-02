/** Serialized per-channel settings transactions and owned platform lifetimes. */
import { randomInt, randomUUID, timingSafeEqual } from 'node:crypto'
import {
  DESKTOP_IM_PAIRING_CODE_ALPHABET,
  parseCardGeneration,
  type CardChannel,
  type CardGeneration,
  type IncomingImMessage,
} from '@deepseek-ai/dsh-experimental-im-feishu/desktop'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import {
  beginPairingInputSchema,
  channelSchema,
  confirmPairingInputSchema,
  connectionConfigSchema,
  type BeginPairingInput,
  type ConfirmPairingInput,
  type ConnectionConfig,
  type ImChannel,
  type ImPairingIdentity,
  type ImPairingState,
  type ImSnapshot,
} from './schema.ts'

/** Runtime resources owned by one saved desktop connection or temporary pairing listener. */
export interface ImConnection {
  readonly cards?: CardChannel

  start(): Promise<void>
  isConnected(): boolean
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
  ): Promise<ImConnection>
  validate(this: void, config: ConnectionConfig): Promise<ConnectionConfig>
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
}
const storedSecretRefSchema = z.string().regex(
  /^desktop-im\/(?:feishu|dingtalk)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
)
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
    let text: string
    try { text = await readFile(this.file(), 'utf8') }
    catch (error) { if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return; throw error }
    const saved = storedSchema.parse(JSON.parse(text))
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

  /** Read the current connection state without exposing credentials.
   * @returns Redacted status, saved settings, and any active in-memory pairing state.
   */
  async snapshot(): Promise<ImSnapshot> {
    this.enforcePairingExpiry()
    const deliveryFailure = this.connection?.hasDeliveryFailure() === true
    const phase = deliveryFailure ? 'error'
      : this.phase === 'connected' && this.connection && !this.connection.isConnected() ? 'connecting' : this.phase
    const pairing = this.pairing === undefined ? undefined : this.projectPairing(this.pairing)
    return {
      channel: this.channel,
      config: this.config ? { ...this.config } : null,
      enabled: this.enabled,
      secretConfigured: await this.owner.hasSecret(this.channel, this.secretRef),
      phase,
      error: this.error ?? (deliveryFailure ? 'delivery' : null),
      ...(pairing === undefined ? {} : { pairing }),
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
        candidate = await this.owner.createPairing(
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

  /** Stop new transactions before awaiting queued work and runtime disposal.
   * @returns Quiescence of queued mutations, pairing transport, and owned connection.
   */
  async close(): Promise<void> {
    this.disposed = true
    const activePairing = this.pairing
    if (activePairing !== undefined) {
      this.clearPairingTimer(activePairing)
      activePairing.code = null
      activePairing.pendingSecret = null
      activePairing.detected = null
    }
    const stopping = this.connection ? this.stop() : Promise.resolve()
    const stoppingPairing = activePairing ? this.teardownPairingTransport(activePairing) : Promise.resolve()
    const results = await Promise.allSettled([this.tail, stopping, stoppingPairing])
    if (results[1].status === 'rejected' || results[2].status === 'rejected') {
      throw new Error('IM shutdown failed')
    }
    await this.stop()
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
      config,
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
