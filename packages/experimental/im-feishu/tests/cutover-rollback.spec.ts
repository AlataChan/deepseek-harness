import { rmSync } from 'node:fs'
import { access, chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { provideCmdline } from '@deepseek-ai/dsh-cmdline'
import {
  CutoverRefusalError,
  DEFAULT_M1_TO_M0_ROLLBACK_UNITS,
  executeCleanDestinationRollback,
  preflightCleanDestinationRollback,
} from '../src/cutover-rollback.ts'
import {
  apply as applyRollbackPlugin,
  resolveRollbackInvocationOptions,
  rollbackPluginConfigSchema,
} from '../src/rollback-plugin.ts'
import { ImWriterLease } from '../src/writer-lease.ts'

async function assertAbsent(filePath: string): Promise<void> {
  await expect(access(filePath)).rejects.toMatchObject({ code: 'ENOENT' })
}

function resetDbFiles(dbPath: string): void {
  for (const suffix of ['', '-wal', '-shm']) rmSync(`${dbPath}${suffix}`, { force: true })
}

function createIngressDb(
  dbPath: string,
  deliveries: readonly Record<string, unknown>[],
  bindings: readonly Record<string, unknown>[] = [],
  publishedCards: readonly Record<string, unknown>[] = [],
): void {
  resetDbFiles(dbPath)
  const db = new DatabaseSync(dbPath)
  try {
    db.exec('PRAGMA journal_mode = WAL')
    db.exec('CREATE TABLE u_im_ingress_operators (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT')
    db.exec('CREATE TABLE u_im_ingress_deliveries (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT')
    db.exec('CREATE TABLE u_im_published_interactions_cards (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT')
    const insertBinding = db.prepare('INSERT INTO u_im_ingress_operators (key, value) VALUES (?, ?)')
    for (const [i, binding] of bindings.entries()) insertBinding.run(`b-${i}`, JSON.stringify(binding))
    const insertDelivery = db.prepare('INSERT INTO u_im_ingress_deliveries (key, value) VALUES (?, ?)')
    for (const [i, delivery] of deliveries.entries()) insertDelivery.run(`d-${i}`, JSON.stringify(delivery))
    const insertCard = db.prepare('INSERT INTO u_im_published_interactions_cards (key, value) VALUES (?, ?)')
    for (const [i, card] of publishedCards.entries()) insertCard.run(`c-${i}`, JSON.stringify(card))
  } finally {
    db.close()
  }
}

function createTenantDb(
  dbPath: string,
  options: {
    receipts?: readonly Record<string, unknown>[]
    tasks?: readonly Record<string, unknown>[]
    questions?: readonly Record<string, unknown>[]
    questionActions?: readonly Record<string, unknown>[]
    approvalActions?: readonly Record<string, unknown>[]
  } = {},
): void {
  resetDbFiles(dbPath)
  const db = new DatabaseSync(dbPath)
  try {
    db.exec('PRAGMA journal_mode = WAL')
    db.exec('CREATE TABLE u_im_tenant_receipt_receipts (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT')
    db.exec('CREATE TABLE u_im_tenant_task_tasks (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT')
    db.exec('CREATE TABLE u_im_dm_clarification_questions (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT')
    db.exec('CREATE TABLE u_im_question_actions_actions (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT')
    db.exec('CREATE TABLE u_im_approval_actions_actions (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT')
    const insertReceipt = db.prepare('INSERT INTO u_im_tenant_receipt_receipts (key, value) VALUES (?, ?)')
    for (const [i, r] of (options.receipts ?? []).entries()) insertReceipt.run(`r-${i}`, JSON.stringify(r))
    const insertTask = db.prepare('INSERT INTO u_im_tenant_task_tasks (key, value) VALUES (?, ?)')
    for (const [i, t] of (options.tasks ?? []).entries()) insertTask.run(`t-${i}`, JSON.stringify(t))
    const insertQuestion = db.prepare('INSERT INTO u_im_dm_clarification_questions (key, value) VALUES (?, ?)')
    for (const [i, q] of (options.questions ?? []).entries()) insertQuestion.run(`q-${i}`, JSON.stringify(q))
    const insertQuestionAction = db.prepare('INSERT INTO u_im_question_actions_actions (key, value) VALUES (?, ?)')
    for (const [i, qa] of (options.questionActions ?? []).entries()) insertQuestionAction.run(`qa-${i}`, JSON.stringify(qa))
    const insertApprovalAction = db.prepare('INSERT INTO u_im_approval_actions_actions (key, value) VALUES (?, ?)')
    for (const [i, aa] of (options.approvalActions ?? []).entries()) insertApprovalAction.run(`aa-${i}`, JSON.stringify(aa))
  } finally {
    db.close()
  }
}

async function writeLedger(ingressDir: string, state: 'starting' | 'ready' | 'stopping' | 'stopped', cleanShutdown: boolean): Promise<void> {
  await writeFile(join(ingressDir, 'lifecycle-ledger.json'), JSON.stringify({
    schemaVersion: 1,
    currentBoot: { state, cleanShutdown, exitCode: cleanShutdown ? 0 : null },
  }), { mode: 0o600 })
}

describe('cutover-rollback (clean-destination M1 -> M0)', () => {
  const dirs: string[] = []
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
  })

  async function setupWorkspace() {
    const raw = await mkdtemp(join(tmpdir(), 'dsh-cutover-test-'))
    const root = await realpath(raw)
    await chmod(root, 0o700)
    dirs.push(root)
    const sourceIngressDir = join(root, 'm1-ingress')
    const sourceTenantStateDir = join(root, 'm1-state')
    const targetIngressDir = join(root, 'm0-ingress')
    await mkdir(sourceIngressDir, { mode: 0o700 })
    await mkdir(sourceTenantStateDir, { mode: 0o700 })
    await mkdir(targetIngressDir, { mode: 0o700 })
    return { root, sourceIngressDir, sourceTenantStateDir, targetIngressDir }
  }

  it('refuses an already populated destination (sqlite or wal/shm sidecars) and preserves existing files untouched', async () => {
    const { sourceIngressDir, sourceTenantStateDir, targetIngressDir } = await setupWorkspace()
    await writeLedger(sourceIngressDir, 'stopped', true)
    createIngressDb(join(sourceIngressDir, 'ingress.sqlite'), [{ deliveryKey: 'evt-1', status: 'completed', outboxStatus: 'sent' }])
    createTenantDb(join(sourceTenantStateDir, 'tenant-runtime.sqlite'), { receipts: [{ deliveryKey: 'evt-1', status: 'completed' }] })

    const destDb = join(targetIngressDir, 'ingress.sqlite')
    const destWal = join(targetIngressDir, 'ingress.sqlite-wal')
    const destShm = join(targetIngressDir, 'ingress.sqlite-shm')
    await writeFile(destDb, 'EXISTING_M0_LEDGER_BYTES')
    await writeFile(destWal, 'EXISTING_M0_WAL_BYTES')
    await writeFile(destShm, 'EXISTING_M0_SHM_BYTES')

    await expect(executeCleanDestinationRollback({ sourceIngressDir, sourceTenantStateDir, targetIngressDir }))
      .rejects.toMatchObject({ name: 'CutoverRefusalError', code: 'ERR_DESTINATION_POPULATED' })

    expect(await readFile(destDb, 'utf8')).toBe('EXISTING_M0_LEDGER_BYTES')
    expect(await readFile(destWal, 'utf8')).toBe('EXISTING_M0_WAL_BYTES')
    expect(await readFile(destShm, 'utf8')).toBe('EXISTING_M0_SHM_BYTES')

    // Even a lone WAL sidecar without main file must refuse fail-closed.
    await rm(destDb)
    await rm(destShm)
    await expect(preflightCleanDestinationRollback({ sourceIngressDir, sourceTenantStateDir, targetIngressDir }))
      .rejects.toMatchObject({ name: 'CutoverRefusalError', code: 'ERR_DESTINATION_POPULATED' })
    expect(await readFile(destWal, 'utf8')).toBe('EXISTING_M0_WAL_BYTES')
  })

  it('refuses active systemd units, active writer leases, unclean stop, unsettled retryable sends, and pending questions with completed ingress rows', async () => {
    const { sourceIngressDir, sourceTenantStateDir, targetIngressDir } = await setupWorkspace()
    await writeLedger(sourceIngressDir, 'stopped', true)
    createIngressDb(join(sourceIngressDir, 'ingress.sqlite'), [{ deliveryKey: 'evt-q', status: 'completed', outboxStatus: 'sent' }])
    createTenantDb(join(sourceTenantStateDir, 'tenant-runtime.sqlite'), {
      receipts: [{ deliveryKey: 'evt-q', status: 'completed' }],
      tasks: [{ taskId: 'task-1', state: 'completed' }],
      questions: [{ questionId: 'q-1', state: 'pending' }],
    })

    // 1. Active systemd service
    await expect(preflightCleanDestinationRollback(
      { sourceIngressDir, sourceTenantStateDir, targetIngressDir, systemdUnits: ['dsh-im-a-single-daemon.service'] },
      { inspectUnit: async () => ({ activeState: 'active', mainPid: 4242 }) },
    )).rejects.toMatchObject({ code: 'ERR_ACTIVE_SERVICE' })

    // 2. Active writer lease
    const lease = await ImWriterLease.acquire(sourceIngressDir)
    try {
      await expect(preflightCleanDestinationRollback({ sourceIngressDir, sourceTenantStateDir, targetIngressDir }))
        .rejects.toMatchObject({ code: 'ERR_ACTIVE_WRITER_LEASE' })
    } finally {
      await lease.release()
    }

    // 3. Pending clarification question even when ingress row is already completed+sent
    await expect(preflightCleanDestinationRollback({ sourceIngressDir, sourceTenantStateDir, targetIngressDir }))
      .rejects.toMatchObject({ code: 'ERR_SOURCE_PENDING_QUESTION' })

    // 4. Waiting/resumable task even when clarification table has no pending row
    createTenantDb(join(sourceTenantStateDir, 'tenant-runtime.sqlite'), {
      receipts: [{ deliveryKey: 'evt-q', status: 'completed' }],
      tasks: [{ taskId: 'task-1', state: 'waiting' }],
      questions: [{ questionId: 'q-1', state: 'accepted' }],
    })
    await expect(preflightCleanDestinationRollback({ sourceIngressDir, sourceTenantStateDir, targetIngressDir }))
      .rejects.toMatchObject({ code: 'ERR_SOURCE_RESUMABLE_TASK' })

    // 5. Unsettled retryable outbox send
    createTenantDb(join(sourceTenantStateDir, 'tenant-runtime.sqlite'), {
      receipts: [{ deliveryKey: 'evt-q', status: 'completed' }],
      tasks: [{ taskId: 'task-1', state: 'completed' }],
    })
    createIngressDb(join(sourceIngressDir, 'ingress.sqlite'), [{ deliveryKey: 'evt-retry', status: 'completed', outboxStatus: 'pending' }])
    await expect(preflightCleanDestinationRollback({ sourceIngressDir, sourceTenantStateDir, targetIngressDir }))
      .rejects.toMatchObject({ code: 'ERR_SOURCE_UNSETTLED_OUTBOX' })

    // 6. Unclean stop ledger
    createIngressDb(join(sourceIngressDir, 'ingress.sqlite'), [{ deliveryKey: 'evt-ok', status: 'completed', outboxStatus: 'sent' }])
    await writeLedger(sourceIngressDir, 'stopping', false)
    await expect(preflightCleanDestinationRollback({ sourceIngressDir, sourceTenantStateDir, targetIngressDir }))
      .rejects.toMatchObject({ code: 'ERR_SOURCE_NOT_STOPPED' })
  })

  it('refuses unrecognized or missing systemd state/PID, non-terminal unknown deliveries, and real persisted pending interaction/action rows with zero destination transfer', async () => {
    const { sourceIngressDir, sourceTenantStateDir, targetIngressDir } = await setupWorkspace()
    const destDbPath = join(targetIngressDir, 'ingress.sqlite')
    await writeLedger(sourceIngressDir, 'stopped', true)
    createIngressDb(join(sourceIngressDir, 'ingress.sqlite'), [
      { deliveryKey: 'evt-clean', status: 'completed', outboxStatus: 'sent', outboxReplyText: 'ok' },
    ])
    createTenantDb(join(sourceTenantStateDir, 'tenant-runtime.sqlite'), {
      receipts: [{ deliveryKey: 'evt-clean', status: 'completed' }],
      tasks: [{ taskId: 'task-1', state: 'completed' }],
    })

    // 1. Systemd unit checks must require a positive known inactive state AND verified zero PID.
    for (const badCase of [
      { unit: 'dsh-im-a-single-daemon.service', status: { activeState: 'unknown', mainPid: 0 } },
      { unit: 'dsh-im-a-single-daemon.service', status: { activeState: null, mainPid: 0 } },
      { unit: 'dsh-im-a-single-daemon.service', status: { activeState: 'inactive', mainPid: null } },
      { unit: 'dsh-im-a-stage1.socket', status: { activeState: 'active', mainPid: null } },
      { unit: 'dsh-im-a-stage1.socket', status: { activeState: 'unknown', mainPid: null } },
    ]) {
      await expect(executeCleanDestinationRollback(
        { sourceIngressDir, sourceTenantStateDir, targetIngressDir, systemdUnits: [badCase.unit] },
        { inspectUnit: async () => badCase.status },
      )).rejects.toMatchObject({ code: 'ERR_ACTIVE_SERVICE' })
      await assertAbsent(destDbPath)
    }

    // 2. Non-terminal ingress execution status 'unknown' (reconcilable by ingress on startup) must be refused.
    createIngressDb(join(sourceIngressDir, 'ingress.sqlite'), [
      {
        deliveryKey: 'evt-refresh-unknown',
        operatorId: 'op-1',
        targetTenantId: 'tenant-a',
        status: 'unknown',
        outboxStatus: 'not_applicable',
        outboxReplyText: null,
        prompt: 'im-op:refresh',
      },
    ])
    await expect(executeCleanDestinationRollback({ sourceIngressDir, sourceTenantStateDir, targetIngressDir }))
      .rejects.toMatchObject({ code: 'ERR_SOURCE_ACTIVE_DELIVERY' })
    await assertAbsent(destDbPath)

    // 3. Real persisted u_im_published_interactions_cards shapes (publication/decision fields, not status).
    for (const cardRow of [
      {
        actionId: '11111111-1111-4111-8111-111111111111',
        deliveryKey: 'evt-clean',
        operatorId: 'op-1',
        targetTenantId: 'tenant-a',
        card: { kind: 'question', actionId: '11111111-1111-4111-8111-111111111111' },
        expiresAt: Date.now() + 60_000,
        publication: 'pending',
        messageId: null,
        decision: 'pending',
      },
      {
        actionId: '22222222-2222-4222-8222-222222222222',
        deliveryKey: 'evt-clean',
        operatorId: 'op-1',
        targetTenantId: 'tenant-a',
        card: { kind: 'approval', actionId: '22222222-2222-4222-8222-222222222222' },
        expiresAt: Date.now() + 60_000,
        publication: 'sent',
        messageId: 'om_sent_card',
        decision: 'pending',
      },
      {
        actionId: '33333333-3333-4333-8333-333333333333',
        deliveryKey: 'evt-clean',
        operatorId: 'op-1',
        targetTenantId: 'tenant-a',
        card: { kind: 'approval', actionId: '33333333-3333-4333-8333-333333333333' },
        expiresAt: Date.now() + 60_000,
        publication: 'sent',
        messageId: 'om_inflight_card',
        decision: 'in_flight',
      },
    ]) {
      createIngressDb(
        join(sourceIngressDir, 'ingress.sqlite'),
        [{ deliveryKey: 'evt-clean', status: 'completed', outboxStatus: 'sent', outboxReplyText: 'ok' }],
        [],
        [cardRow],
      )
      await expect(executeCleanDestinationRollback({ sourceIngressDir, sourceTenantStateDir, targetIngressDir }))
        .rejects.toMatchObject({ code: 'ERR_SOURCE_PENDING_INTERACTION' })
      await assertAbsent(destDbPath)
    }

    // Reset ingress to clean before verifying persisted tenant question/approval action tables.
    createIngressDb(join(sourceIngressDir, 'ingress.sqlite'), [
      { deliveryKey: 'evt-clean', status: 'completed', outboxStatus: 'sent', outboxReplyText: 'ok' },
    ])

    // 4. Real persisted u_im_question_actions_actions row (persisted field is `state`, not `status`).
    createTenantDb(join(sourceTenantStateDir, 'tenant-runtime.sqlite'), {
      receipts: [{ deliveryKey: 'evt-clean', status: 'completed' }],
      tasks: [{ taskId: 'task-1', state: 'completed' }],
      questionActions: [{
        actionId: '44444444-4444-4444-8444-444444444444',
        deliveryKey: 'evt-clean',
        operatorId: 'op-1',
        actor: { provider: 'feishu', appId: 'app-1', tenantId: 't-1', chatId: 'c-1', senderId: 'u-1' },
        state: 'pending',
        expiresAt: Date.now() + 60_000,
      }],
    })
    await expect(executeCleanDestinationRollback({ sourceIngressDir, sourceTenantStateDir, targetIngressDir }))
      .rejects.toMatchObject({ code: 'ERR_SOURCE_PENDING_QUESTION' })
    await assertAbsent(destDbPath)

    // 5. Real persisted u_im_approval_actions_actions row (persisted field is `state`, not `status`).
    createTenantDb(join(sourceTenantStateDir, 'tenant-runtime.sqlite'), {
      receipts: [{ deliveryKey: 'evt-clean', status: 'completed' }],
      tasks: [{ taskId: 'task-1', state: 'completed' }],
      approvalActions: [{
        actionId: '55555555-5555-4555-8555-555555555555',
        deliveryKey: 'evt-clean',
        operatorId: 'op-1',
        actor: { provider: 'feishu', appId: 'app-1', tenantId: 't-1', chatId: 'c-1', senderId: 'u-1' },
        toolName: 'fs_write',
        summary: 'write file',
        scope: 'workspace',
        state: 'pending',
        expiresAt: Date.now() + 60_000,
      }],
    })
    await expect(executeCleanDestinationRollback({ sourceIngressDir, sourceTenantStateDir, targetIngressDir }))
      .rejects.toMatchObject({ code: 'ERR_SOURCE_PENDING_INTERACTION' })
    await assertAbsent(destDbPath)
  })

  it('hands off a consistent 0600 SQLite snapshot on a cleanly drained source, preserves uncertain terminal sends, and refuses re-running onto the populated target', async () => {
    const { sourceIngressDir, sourceTenantStateDir, targetIngressDir } = await setupWorkspace()
    await writeLedger(sourceIngressDir, 'stopped', true)
    createIngressDb(
      join(sourceIngressDir, 'ingress.sqlite'),
      [
        { deliveryKey: 'evt-completed', status: 'completed', outboxStatus: 'sent', outboxAttempts: 1, outboxReplyText: 'ok' },
        { deliveryKey: 'evt-cancelled', status: 'failed', outboxStatus: 'pending', outboxAttempts: 0, outboxReplyText: null },
        { deliveryKey: 'evt-uncertain', status: 'completed', outboxStatus: 'unknown', outboxAttempts: 1, outboxReplyText: 'maybe' },
      ],
      [{ bindingKey: 'b-1', revokedAt: '2026-11-29T00:00:00.000Z' }],
      [
        { actionId: '66666666-6666-4666-8666-666666666666', publication: 'sent', decision: 'accepted' },
        { actionId: '77777777-7777-4777-8777-777777777777', publication: 'failed', decision: 'pending' },
      ],
    )
    createTenantDb(join(sourceTenantStateDir, 'tenant-runtime.sqlite'), {
      receipts: [
        { deliveryKey: 'evt-completed', status: 'completed' },
        { deliveryKey: 'evt-uncertain', status: 'completed' },
      ],
      tasks: [{ taskId: 'task-1', state: 'completed' }],
      questions: [{ questionId: 'q-1', state: 'accepted' }],
      questionActions: [{ actionId: '88888888-8888-4888-8888-888888888888', state: 'consumed' }],
      approvalActions: [{ actionId: '99999999-9999-4999-8999-999999999999', state: 'cancelled' }],
    })

    const result = await executeCleanDestinationRollback(
      {
        sourceIngressDir,
        sourceTenantStateDir,
        targetIngressDir,
        systemdUnits: [...DEFAULT_M1_TO_M0_ROLLBACK_UNITS],
      },
      {
        inspectUnit: async unit => ({
          activeState: 'inactive',
          mainPid: unit.endsWith('.socket') ? null : 0,
        }),
      },
    )

    expect(result.transferred).toBe(true)
    expect(result.deliveryCount).toBe(3)
    expect(result.bindingCount).toBe(1)
    expect(result.preservedUncertainCount).toBe(1)
    expect(result.snapshotSha256).toMatch(/^[a-f0-9]{64}$/)

    const destStat = await stat(result.destinationPath)
    expect(destStat.mode & 0o777).toBe(0o600)

    const destDb = new DatabaseSync(result.destinationPath, { readOnly: true })
    try {
      const rows = destDb.prepare('SELECT value FROM u_im_ingress_deliveries').all() as Array<{ value: string }>
      const parsed = rows.map(r => JSON.parse(r.value) as { deliveryKey: string; outboxStatus: string })
      expect(parsed.find(r => r.deliveryKey === 'evt-uncertain')?.outboxStatus).toBe('unknown')
    } finally {
      destDb.close()
    }

    // Re-running onto the now-populated destination MUST refuse fail-closed.
    await expect(executeCleanDestinationRollback({ sourceIngressDir, sourceTenantStateDir, targetIngressDir }))
      .rejects.toBeInstanceOf(CutoverRefusalError)
  })

  it('merges rollback plugin CLI flags with --check-unit strictly additive to the four required standard units', () => {
    const config = rollbackPluginConfigSchema.parse({})
    expect(config.systemdUnits).toEqual([...DEFAULT_M1_TO_M0_ROLLBACK_UNITS])

    const resolvedDefault = resolveRollbackInvocationOptions(config, [])
    expect(resolvedDefault.help).toBe(false)
    if (!resolvedDefault.help) {
      expect(resolvedDefault.options.systemdUnits).toEqual([...DEFAULT_M1_TO_M0_ROLLBACK_UNITS])
    }

    // Passing --check-unit adds to the standard 4 units rather than dropping any of them.
    const resolvedAdditive = resolveRollbackInvocationOptions(config, [
      '--check-unit', 'dsh-im-a-resident.service',
      '--check-unit', 'dsh-im-a-stage1.socket',
      '--owner-uid', '22001',
      '--owner-gid', '22001',
      '--dry-run',
    ])
    expect(resolvedAdditive.help).toBe(false)
    if (!resolvedAdditive.help) {
      expect(resolvedAdditive.options.systemdUnits).toEqual([
        ...DEFAULT_M1_TO_M0_ROLLBACK_UNITS,
        'dsh-im-a-resident.service',
      ])
      expect(resolvedAdditive.options.targetUid).toBe(22001)
      expect(resolvedAdditive.options.targetGid).toBe(22001)
      expect(resolvedAdditive.options.dryRun).toBe(true)
    }

    expect(() => resolveRollbackInvocationOptions(config, ['--owner-uid', 'not-a-number'])).toThrow(/Invalid --owner-uid/)
    expect(resolveRollbackInvocationOptions(config, ['--help'])).toEqual({ help: true })
  })

  it('runs one-shot rollback via Cordis rollback-plugin with exit 2 on refusal (zero write) and exit 0 on clean transfer', async () => {
    const { sourceIngressDir, sourceTenantStateDir, targetIngressDir } = await setupWorkspace()
    const destDbPath = join(targetIngressDir, 'ingress.sqlite')
    await writeLedger(sourceIngressDir, 'stopped', true)
    createIngressDb(join(sourceIngressDir, 'ingress.sqlite'), [
      { deliveryKey: 'evt-1', status: 'completed', outboxStatus: 'sent', outboxReplyText: 'ok' },
    ])
    createTenantDb(join(sourceTenantStateDir, 'tenant-runtime.sqlite'), {
      receipts: [{ deliveryKey: 'evt-1', status: 'completed' }],
      tasks: [{ taskId: 'task-1', state: 'completed' }],
    })

    const runPlugin = async (
      args: readonly string[],
      inspectUnit: (unit: string) => Promise<{ readonly activeState: string | null; readonly mainPid: number | null }>,
    ): Promise<{ exitCode: number; stdout: string; stderr: string }> => {
      const ctx = new Context()
      let stdout = ''
      let stderr = ''
      let resolveExit!: (code: number) => void
      const exitPromise = new Promise<number>((resolve) => { resolveExit = resolve })
      const readyListeners = new Set<() => void>()
      provideCmdline(ctx, {
        args,
        exit: (code) => { resolveExit(code) },
        ready: {
          onReady(listener) {
            readyListeners.add(listener)
            return () => { readyListeners.delete(listener) }
          },
        },
      })
      try {
        applyRollbackPlugin(ctx, {
          sourceIngressDir,
          sourceTenantStateDir,
          targetIngressDir,
        }, {
          inspector: { inspectUnit },
          writeStdout: (chunk) => { stdout += chunk },
          writeStderr: (chunk) => { stderr += chunk },
        })
        for (const listener of readyListeners) listener()
        const exitCode = await exitPromise
        return { exitCode, stdout, stderr }
      } finally {
        await ctx.fiber.dispose()
      }
    }

    // Passing --check-unit extra.service MUST still inspect and refuse active dsh-im-a-stage1.socket.
    const refused = await runPlugin(
      ['--check-unit', 'dsh-im-extra.service'],
      async unit => unit === 'dsh-im-a-stage1.socket'
        ? { activeState: 'active', mainPid: null }
        : { activeState: 'inactive', mainPid: unit.endsWith('.socket') ? null : 0 },
    )
    expect(refused.exitCode).toBe(2)
    expect(JSON.parse(refused.stderr)).toMatchObject({ ok: false, code: 'ERR_ACTIVE_SERVICE' })
    await assertAbsent(destDbPath)

    // Clean run exits 0 and writes the 0600 snapshot.
    const passed = await runPlugin(
      ['--check-unit', 'dsh-im-extra.service'],
      async unit => ({ activeState: 'inactive', mainPid: unit.endsWith('.socket') ? null : 0 }),
    )
    expect(passed.exitCode).toBe(0)
    expect(JSON.parse(passed.stdout)).toMatchObject({ ok: true, transferred: true, deliveryCount: 1 })
    expect((await stat(destDbPath)).mode & 0o777).toBe(0o600)
  })
})
