/**
 * Per-provider-account in-flight bound for Lead and seat requests.
 * A known rate-limit finish with zero prior output may be retried up to the configured count.
 * Unknown failures or streams that already emitted output are never retried.
 * @module @deepseek-ai/dsh-experimental-im-feishu/provider-request-gate
 */
import { setTimeout as delay } from 'node:timers/promises'

/** Chunk the gate can recognize as a provider rate limit. Other failures stay unknown. */
export interface RateLimitChunk {
  readonly type?: string
  readonly kind?: string
  readonly reason?: {
    readonly kind?: string
    readonly failure?: { readonly code?: string; readonly providerRetryAfterMs?: number }
  }
  readonly failure?: { readonly code?: string; readonly providerRetryAfterMs?: number }
}

function rateLimitFailure(chunk: unknown): { readonly code: string; readonly providerRetryAfterMs?: number } | undefined {
  if (typeof chunk !== 'object' || chunk === null) return undefined
  // Real dsh-llm StreamChunk shape: { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', ... } } }
  if ('type' in chunk && chunk.type === 'finish' && 'reason' in chunk
    && typeof chunk.reason === 'object' && chunk.reason !== null
    && 'kind' in chunk.reason && chunk.reason.kind === 'error'
    && 'failure' in chunk.reason && typeof chunk.reason.failure === 'object' && chunk.reason.failure !== null
    && 'code' in chunk.reason.failure && typeof chunk.reason.failure.code === 'string') {
    const retryAfter = 'providerRetryAfterMs' in chunk.reason.failure
      && typeof chunk.reason.failure.providerRetryAfterMs === 'number'
      && Number.isFinite(chunk.reason.failure.providerRetryAfterMs)
      && chunk.reason.failure.providerRetryAfterMs > 0
      ? chunk.reason.failure.providerRetryAfterMs
      : undefined
    return { code: chunk.reason.failure.code, ...(retryAfter !== undefined ? { providerRetryAfterMs: retryAfter } : {}) }
  }
  // Compact error-chunk shape used by focused unit tests.
  if ('kind' in chunk && chunk.kind === 'error'
    && 'failure' in chunk && typeof chunk.failure === 'object' && chunk.failure !== null
    && 'code' in chunk.failure && typeof chunk.failure.code === 'string') {
    const retryAfter = 'providerRetryAfterMs' in chunk.failure
      && typeof chunk.failure.providerRetryAfterMs === 'number'
      && Number.isFinite(chunk.failure.providerRetryAfterMs)
      && chunk.failure.providerRetryAfterMs > 0
      ? chunk.failure.providerRetryAfterMs
      : undefined
    return { code: chunk.failure.code, ...(retryAfter !== undefined ? { providerRetryAfterMs: retryAfter } : {}) }
  }
  return undefined
}

/**
 * Whether this chunk is a known provider rate limit.
 * @param chunk - One stream chunk.
 * @returns True only for the provider's rate-limit code.
 */
export function isKnownRateLimit(chunk: unknown): boolean {
  return rateLimitFailure(chunk)?.code === 'RATE_LIMIT'
}

interface ProviderSlot {
  inFlight: number
  readonly waiters: Array<() => void>
}

/**
 * Serializes requests up to `limit` per provider account and retries only a known pre-output rate-limit finish.
 */
export class ProviderRequestGate {
  private readonly slots = new Map<string, ProviderSlot>()

  /**
   * @param limit - Maximum Lead and seat requests in flight for one provider account.
   * @param maxRetries - Extra attempts after a known rate-limit chunk. Zero forwards the first limit.
   * @param retryDelayMs - Base delay in milliseconds before retrying a rate limit; capped by `maxRetryDelayMs`.
   * @param maxRetryDelayMs - Upper bound for any provider-requested retry-after wait.
   */
  constructor(
    readonly limit: number,
    readonly maxRetries: number,
    readonly retryDelayMs = 0,
    readonly maxRetryDelayMs = 2_000,
  ) {
    if (!Number.isInteger(limit) || limit < 1) throw new Error('Provider request limit must be a positive integer')
    if (!Number.isInteger(maxRetries) || maxRetries < 0) throw new Error('Rate-limit retry bound must be a non-negative integer')
    if (!Number.isInteger(retryDelayMs) || retryDelayMs < 0) throw new Error('Rate-limit retry delay must be a non-negative integer')
    if (!Number.isInteger(maxRetryDelayMs) || maxRetryDelayMs < 0) throw new Error('Rate-limit max delay must be a non-negative integer')
  }

  /**
   * Run one stream under the shared per-provider-account bound.
   * A known rate-limit chunk with zero prior chunks is swallowed while retries remain, then forwarded once the bound is spent.
   * Streams that already yielded output or threw an unknown error are never retried.
   * @param open - Opens one attempt. A throw is an unknown outcome and is not retried.
   * @param providerAccount - Provider account key. Defaults to `'default'`.
   * @param signal - Optional caller cancellation signal.
   * @returns The forwarded chunks.
   */
  async *run<T>(
    open: () => AsyncIterable<T>,
    providerAccount = 'default',
    signal?: AbortSignal,
  ): AsyncGenerator<T> {
    await this.acquire(providerAccount, signal)
    try {
      let attempt = 0
      while (true) {
        signal?.throwIfAborted()
        let limited = false
        let retryWaitMs = this.retryDelayMs
        let emittedNonTerminal = false
        for await (const chunk of open()) {
          const failure = rateLimitFailure(chunk)
          if (failure?.code === 'RATE_LIMIT' && !emittedNonTerminal && attempt < this.maxRetries) {
            limited = true
            retryWaitMs = Math.min(
              this.maxRetryDelayMs,
              Math.max(this.retryDelayMs, failure.providerRetryAfterMs ?? this.retryDelayMs),
            )
            break
          }
          emittedNonTerminal = true
          yield chunk
        }
        if (!limited) return
        attempt += 1
        if (retryWaitMs > 0) await delay(retryWaitMs, undefined, { signal })
      }
    } finally {
      this.release(providerAccount)
    }
  }

  private slot(providerAccount: string): ProviderSlot {
    const existing = this.slots.get(providerAccount)
    if (existing) return existing
    const created: ProviderSlot = { inFlight: 0, waiters: [] }
    this.slots.set(providerAccount, created)
    return created
  }

  private async acquire(providerAccount: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    const entry = this.slot(providerAccount)
    if (entry.inFlight < this.limit) {
      entry.inFlight += 1
      return
    }
    await new Promise<void>((resolve, reject) => {
      const onGrant = () => {
        signal?.removeEventListener('abort', onAbort)
        resolve()
      }
      const onAbort = () => {
        const index = entry.waiters.indexOf(onGrant)
        if (index >= 0) entry.waiters.splice(index, 1)
        reject(signal?.reason instanceof Error ? signal.reason : new Error('Aborted while waiting for provider request slot'))
      }
      entry.waiters.push(onGrant)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  private release(providerAccount: string): void {
    const entry = this.slots.get(providerAccount)
    if (!entry) return
    const next = entry.waiters.shift()
    if (next) next()
    else {
      entry.inFlight -= 1
      if (entry.inFlight === 0 && entry.waiters.length === 0) this.slots.delete(providerAccount)
    }
  }
}
