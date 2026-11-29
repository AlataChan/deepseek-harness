/** One provider-account bound, with retries only for a known rate limit. */
import { describe, expect, it } from 'vitest'
import { ProviderRequestGate } from '../src/provider-request-gate.ts'

describe('provider request gate', () => {
  it('keeps a second request waiting until the first releases the slot', async () => {
    const gate = new ProviderRequestGate(1, 0)
    let active = 0
    let max = 0
    const run = async () => {
      for await (const chunk of gate.run(async function* () {
        active += 1
        max = Math.max(max, active)
        await new Promise((resolve) => { setTimeout(resolve, 20) })
        active -= 1
        yield chunkOf('done')
      })) {
        expect(chunk.kind).toBe('done')
      }
    }
    await Promise.all([run(), run()])
    expect(max).toBe(1)
  })

  it('retries a known rate limit and then forwards it when the bound is spent', async () => {
    let calls = 0
    const chunks = []
    for await (const chunk of new ProviderRequestGate(1, 2).run(async function* () {
      calls += 1
      yield calls < 3 ? { kind: 'error', failure: { code: 'RATE_LIMIT' } } : chunkOf('text')
    })) chunks.push(chunk)
    expect(calls).toBe(3)
    expect(chunks).toEqual([chunkOf('text')])

    const forwarded = []
    for await (const chunk of new ProviderRequestGate(1, 0).run(async function* () {
      yield { kind: 'error', failure: { code: 'RATE_LIMIT' } }
    })) forwarded.push(chunk)
    expect(forwarded).toEqual([{ kind: 'error', failure: { code: 'RATE_LIMIT' } }])
  })

  it('does not retry an unknown failure', async () => {
    const gate = new ProviderRequestGate(1, 2)
    let calls = 0
    await expect((async () => {
      for await (const chunk of gate.run(() => {
        calls += 1
        throw new Error(`unknown ${chunkKind()}`)
      })) {
        expect(chunk).toBeUndefined()
      }
    })()).rejects.toThrow(/unknown/)
    expect(calls).toBe(1)
  })

  it('retries real dsh-llm finish RATE_LIMIT chunks before output, never after partial output, and isolates provider accounts', async () => {
    const gate = new ProviderRequestGate(1, 2, 1)
    let attempts = 0
    const results: unknown[] = []
    for await (const chunk of gate.run(async function* () {
      attempts += 1
      if (attempts < 3) {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', providerRetryAfterMs: 1 } } }
        return
      }
      yield { type: 'text-delta', text: 'ok' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }, 'deepseek-official')) {
      results.push(chunk)
    }
    expect(attempts).toBe(3)
    expect(results).toEqual([
      { type: 'text-delta', text: 'ok' },
      { type: 'finish', reason: { kind: 'stop' } },
    ])

    // Partial output already yielded: outcome is unknown, so RATE_LIMIT must not retry.
    let partialAttempts = 0
    const partialOut: unknown[] = []
    for await (const chunk of gate.run(async function* () {
      partialAttempts += 1
      yield { type: 'text-delta', text: 'half' }
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT' } } }
    }, 'deepseek-official')) {
      partialOut.push(chunk)
    }
    expect(partialAttempts).toBe(1)
    expect(partialOut).toHaveLength(2)

    // Distinct provider accounts maintain independent concurrency buckets.
    let overlapping = 0
    let maxOverlap = 0
    const runAccount = async (account: string) => {
      for await (const _chunk of gate.run(async function* () {
        overlapping += 1
        maxOverlap = Math.max(maxOverlap, overlapping)
        await new Promise((resolve) => { setTimeout(resolve, 25) })
        overlapping -= 1
        yield { type: 'finish', reason: { kind: 'stop' } }
      }, account)) {
        // drain
      }
    }
    await Promise.all([runAccount('provider-a'), runAccount('provider-b')])
    expect(maxOverlap).toBe(2)

    // AbortSignal cancels waiting backoff without retrying.
    const abort = new AbortController()
    const slowGate = new ProviderRequestGate(1, 2, 5000)
    let abortAttempts = 0
    setTimeout(() => { abort.abort(new Error('cancelled')) }, 15)
    await expect((async () => {
      for await (const _chunk of slowGate.run(async function* () {
        abortAttempts += 1
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', providerRetryAfterMs: 5000 } } }
      }, 'deepseek-official', abort.signal)) {
        // drain
      }
    })()).rejects.toThrow(/abort|cancel/i)
    expect(abortAttempts).toBe(1)
  })
})

function chunkOf(kind: string): { kind: string } {
  return { kind }
}

function chunkKind(): string {
  return 'boom'
}
