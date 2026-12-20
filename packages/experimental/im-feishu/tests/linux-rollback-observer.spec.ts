/**
 * Deterministic unit tests for the F8 Linux v6 rollback qualification journal
 * observer so slow x64/QEMU hosts wait up to the existing bounded external
 * qualification timeout without weakening refusal assertions or retrying starts.
 */

import { describe, expect, it } from 'vitest'
import {
  JOURNAL_POLL_INTERVAL_MS,
  observeFailClosedJournal,
  resolveBoundedTimeoutMs,
} from './linux/qualify-p1-v6-rollback-recovery.ts'

describe('qualify-p1-v6-rollback-recovery fail-closed journal observer (F8)', () => {
  it('observes authentic STORE_VERSION_NEWER refusal arriving at 98s on slow x64 QEMU within the bounded 300s timeout', async () => {
    let clockMs = 0
    const result = await observeFailClosedJournal({
      timeoutMs: 300_000,
      pollIntervalMs: JOURNAL_POLL_INTERVAL_MS,
      now: () => clockMs,
      sleep: async (ms) => { clockMs += ms },
      readJournal: async () => {
        // Simulate ~150ms docker exec journalctl latency per poll.
        clockMs += 150
        if (clockMs >= 98_000) {
          return 'dsh-im-a-resident: Error [STORE_VERSION_NEWER]: unit im_cloud_deployment requires schema 6 (binary supports 5)'
        }
        return 'systemd[1]: Started dsh-im-a-resident.service.'
      },
    })

    expect(result.matched).toBe(true)
    expect(result.elapsedMs).toBeGreaterThanOrEqual(98_000)
    expect(result.elapsedMs).toBeLessThan(300_000)
    expect(result.journal).toContain('STORE_VERSION_NEWER')
    expect(result.journal).toContain('im_cloud_deployment')
  })

  it('keeps the refusal assertion strict and fails closed when only partial text appears before deadline', async () => {
    let clockMs = 0
    const result = await observeFailClosedJournal({
      timeoutMs: 30_000,
      pollIntervalMs: 500,
      now: () => clockMs,
      sleep: async (ms) => { clockMs += ms },
      readJournal: async () => {
        clockMs += 100
        // Missing `im_cloud_deployment` -> must NOT falsely match.
        return 'STORE_VERSION_NEWER on unrelated unit'
      },
    })

    expect(result.matched).toBe(false)
    expect(result.elapsedMs).toBeGreaterThanOrEqual(30_000)
  })

  it('enforces existing [30000, 1800000] bounds on DSH_QUALIFY_DOCKER_TIMEOUT_MS', () => {
    expect(resolveBoundedTimeoutMs('DSH_QUALIFY_DOCKER_TIMEOUT_MS', 300_000, {})).toBe(300_000)
    expect(resolveBoundedTimeoutMs('DSH_QUALIFY_DOCKER_TIMEOUT_MS', 300_000, {
      DSH_QUALIFY_DOCKER_TIMEOUT_MS: '420000',
    })).toBe(420_000)
    expect(() => resolveBoundedTimeoutMs('DSH_QUALIFY_DOCKER_TIMEOUT_MS', 300_000, {
      DSH_QUALIFY_DOCKER_TIMEOUT_MS: '5000',
    })).toThrow(/30000.*1800000/)
    expect(() => resolveBoundedTimeoutMs('DSH_QUALIFY_DOCKER_TIMEOUT_MS', 300_000, {
      DSH_QUALIFY_DOCKER_TIMEOUT_MS: '9999999',
    })).toThrow(/30000.*1800000/)
  })
})
