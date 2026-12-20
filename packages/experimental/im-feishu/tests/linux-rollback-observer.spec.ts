/**
 * Deterministic unit tests for the F8 Linux v6 rollback qualification journal
 * observer so slow x64/QEMU hosts wait up to the existing bounded external
 * qualification timeout without weakening refusal assertions or retrying starts.
 */

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  JOURNAL_POLL_INTERVAL_MS,
  cleanupQualificationContainer,
  observeFailClosedJournal,
  resolveAdminClientTimeoutMs,
  resolveBoundedTimeoutMs,
  resolveContainerCleanupTimeoutMs,
  resolveQualificationStageExecTimeoutMs,
  runQualificationStage,
} from './linux/qualify-p1-v6-rollback-recovery.ts'

const ROLLBACK_SCRIPT_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  'linux/qualify-p1-v6-rollback-recovery.ts',
)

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

  it('applies the bounded test-only emulated x64 admin client timeout consistently across all four rollback clients without altering native behavior', () => {
    const source = readFileSync(ROLLBACK_SCRIPT_PATH, 'utf8')
    const clientCtors = source.match(/new RemoteResidentAdminClient\(\{[^\n]+\}\)/g) ?? []
    expect(clientCtors.length).toBe(4)
    for (const ctor of clientCtors) {
      expect(ctor).toContain('timeoutMs: ${adminClientTimeoutMs}')
    }
    const ipcCtors = source.match(/new AdminControlIpcClient\([^)]+\)/g) ?? []
    expect(ipcCtors.length).toBe(2)
    for (const ctor of ipcCtors) {
      expect(ctor).toContain('${adminClientTimeoutMs}')
    }

    const nativeArmTarball = '/tmp/octopus-linux-arm64-0.2.1-alpha.1.tar.gz'
    const emulatedX64Tarball = '/tmp/octopus-linux-x64-0.2.1-alpha.1.tar.gz'

    // Native hosts keep exact 15s admin client timeout, 300s stage timeout, and 30s cleanup timeout.
    expect(resolveAdminClientTimeoutMs(nativeArmTarball, 300_000, {}, 'arm64')).toBe(15_000)
    expect(resolveAdminClientTimeoutMs(emulatedX64Tarball, 300_000, {}, 'x64')).toBe(15_000)
    expect(resolveQualificationStageExecTimeoutMs(nativeArmTarball, 300_000, 600_000, 'arm64')).toBe(300_000)
    expect(resolveContainerCleanupTimeoutMs(nativeArmTarball, 15_000, 'arm64')).toBe(30_000)

    // Emulated x64 on arm64 applies the bounded [45000, 60000] admin client policy and outer stage budget.
    expect(resolveAdminClientTimeoutMs(emulatedX64Tarball, 300_000, {}, 'arm64')).toBe(45_000)
    expect(resolveAdminClientTimeoutMs(emulatedX64Tarball, 600_000, {}, 'arm64')).toBe(60_000)
    expect(resolveQualificationStageExecTimeoutMs(emulatedX64Tarball, 300_000, 600_000, 'arm64')).toBe(600_000)
    expect(resolveContainerCleanupTimeoutMs(emulatedX64Tarball, 45_000, 'arm64')).toBe(45_000)

    // Explicit env override stays bounded to [5000, 60000].
    expect(resolveAdminClientTimeoutMs(nativeArmTarball, 300_000, {
      DSH_QUALIFY_ADMIN_CLIENT_TIMEOUT_MS: '25000',
    }, 'arm64')).toBe(25_000)
    expect(() => resolveAdminClientTimeoutMs(nativeArmTarball, 300_000, {
      DSH_QUALIFY_ADMIN_CLIENT_TIMEOUT_MS: '120000',
    }, 'arm64')).toThrow(/5000.*60000/)
  })

  it('identifies stage and elapsed time on failure while redacting credentials and stripping embedded script text', async () => {
    let clockMs = 1_000
    const fakeExecError = Object.assign(
      new Error(
        'Command failed: docker --context desktop-linux exec ctr-1 /opt/octopus/current/bin/node --input-type=module -e '
        + "import { RemoteResidentAdminClient } from '/opt/octopus/current/node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib/index.js';\n"
        + 'const adminToken = "tok_super_secret_admin_12345";\n'
        + 'ResidentAdminClientError: Admin TLS request timed out after 15000ms\n',
      ),
      {
        code: 1,
        stderr: [
          'ResidentAdminClientError: Admin TLS request timed out after 15000ms',
          'Authorization: Bearer secret_bearer_token_987654321',
          '{"adminToken":"tok_super_secret_admin_12345","deviceToken":"dev_secret_999","inviteCode":"INV-SECRET-42"}',
          '-----BEGIN PRIVATE KEY-----\nMIIBVQIBADANBgkqhkiG9w0BAQEFAA==\n-----END PRIVATE KEY-----',
        ].join('\n'),
      },
    )

    let caughtMessage = ''
    try {
      await runQualificationStage(
        'qualify-p1-v6-rollback-recovery',
        'populate_v6_mixed_records',
        async () => {
          clockMs += 15_240
          throw fakeExecError
        },
        () => clockMs,
      )
    } catch (error: unknown) {
      caughtMessage = error instanceof Error ? error.message : String(error)
    }

    expect(caughtMessage).toContain('qualify-p1-v6-rollback-recovery')
    expect(caughtMessage).toContain("Stage 'populate_v6_mixed_records' failed")
    expect(caughtMessage).toContain('elapsedMs=15240')
    expect(caughtMessage).toContain('exitCode=1')
    expect(caughtMessage).toContain('Admin TLS request timed out after 15000ms')
    expect(caughtMessage).not.toContain('Command failed:')
    expect(caughtMessage).not.toContain('import { RemoteResidentAdminClient }')
    expect(caughtMessage).not.toContain('tok_super_secret_admin_12345')
    expect(caughtMessage).not.toContain('secret_bearer_token_987654321')
    expect(caughtMessage).not.toContain('dev_secret_999')
    expect(caughtMessage).not.toContain('INV-SECRET-42')
    expect(caughtMessage).not.toContain('MIIBVQIBADANBgkqhkiG9w0BAQEFAA==')
    expect(caughtMessage).toContain('[REDACTED]')
    expect(caughtMessage).toContain('[REDACTED_PEM]')

    // Also verify redaction when stderr is empty and only error.message holds `Command failed: ... -e <script>`.
    let messageOnlyCaught = ''
    try {
      await runQualificationStage(
        'qualify-p1-v6-rollback-recovery',
        'seed_genuine_v5_baseline',
        async () => {
          clockMs += 45_010
          throw Object.assign(
            new Error(
              'Command failed: docker --context desktop-linux exec ctr-1 /opt/octopus/current/bin/node --input-type=module -e '
              + "import { RemoteResidentAdminClient } from '/opt/octopus/current/node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib/index.js';\n"
              + 'const client = new RemoteResidentAdminClient({ endpointUrl: "https://127.0.0.1:8444", caCertPem, serverCertSha256 });\n'
              + 'Error: Admin TLS request timed out after 45000ms (deviceToken=dev_tok_leak_001)\n',
            ),
            { killed: true, signal: 'SIGTERM', stderr: '' },
          )
        },
        () => clockMs,
      )
    } catch (error: unknown) {
      messageOnlyCaught = error instanceof Error ? error.message : String(error)
    }
    expect(messageOnlyCaught).toContain("Stage 'seed_genuine_v5_baseline' failed")
    expect(messageOnlyCaught).toContain('elapsedMs=45010')
    expect(messageOnlyCaught).toContain('timedOut=true')
    expect(messageOnlyCaught).toContain('Admin TLS request timed out after 45000ms')
    expect(messageOnlyCaught).not.toContain('Command failed:')
    expect(messageOnlyCaught).not.toContain('import { RemoteResidentAdminClient }')
    expect(messageOnlyCaught).not.toContain('dev_tok_leak_001')
    expect(messageOnlyCaught).toContain('deviceToken=[REDACTED]')
  })

  it('cleans up qualification containers cleanly after failures, retrying transient errors without masking the stage error', async () => {
    // 1. No-op when container was never launched.
    const skipped = await cleanupQualificationContainer({
      containerRef: undefined,
      timeoutMs: 30_000,
      removeContainer: async () => { throw new Error('should not be called') },
    })
    expect(skipped).toEqual({ attempted: false, removed: false, attempts: 0 })

    // 2. Retries once on transient docker rm failure and succeeds.
    let retryCalls = 0
    const retried = await cleanupQualificationContainer({
      containerRef: 'dsh-p1-v6-rb-test1',
      timeoutMs: 45_000,
      removeContainer: async () => {
        retryCalls += 1
        if (retryCalls === 1) throw new Error('daemon temporarily busy')
      },
    })
    expect(retried).toEqual({ attempted: true, removed: true, attempts: 2 })

    // 3. Treats "No such container" as already removed without retrying.
    let goneCalls = 0
    const alreadyGone = await cleanupQualificationContainer({
      containerRef: 'dsh-p1-v6-rb-test2',
      timeoutMs: 30_000,
      removeContainer: async () => {
        goneCalls += 1
        throw new Error('Error response from daemon: No such container: dsh-p1-v6-rb-test2')
      },
    })
    expect(alreadyGone).toEqual({ attempted: true, removed: true, attempts: 1 })
    expect(goneCalls).toBe(1)

    // 4. Emits sanitized warning and never throws if both cleanup attempts fail.
    const warnings: string[] = []
    const failedCleanup = await cleanupQualificationContainer({
      containerRef: 'dsh-p1-v6-rb-test3',
      timeoutMs: 45_000,
      removeContainer: async () => {
        throw new Error('rm timed out Bearer leak_token_should_redact')
      },
      onWarning: (msg) => { warnings.push(msg) },
    })
    expect(failedCleanup).toEqual({ attempted: true, removed: false, attempts: 2 })
    expect(warnings.length).toBe(1)
    expect(warnings[0]).toContain('dsh-p1-v6-rb-test3')
    expect(warnings[0]).not.toContain('leak_token_should_redact')
    expect(warnings[0]).toContain('Bearer [REDACTED]')
  })
})
