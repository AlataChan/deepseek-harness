/** Private-route reservation, snapshot pin and path gate. No live IM credentials. */
import { cp, mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { SqliteStorageBackend } from '@deepseek-ai/dsh-storage-sqlite'
import { SessionId } from '@deepseek-ai/dsh-session'
import { describe, expect, it, vi } from 'vitest'
import { authorizePrivateTask, personKey, TaskAdmissionError, type BoundAssistantRoute, type VerifiedPerson } from '../src/person-identity.ts'
import { confineTaskPath, ProjectPublisher } from '../src/project-publication.ts'
import { decideTaskTool, type TaskToolDecision } from '../src/task-tool-gate.ts'
import { TaskAuthority, taskDomainSpec, type TaskCommand, type TaskRecord } from '../src/task-authority.ts'
import { TenantRuntimeService } from '../src/runtime-service.ts'
import { createServiceFixture } from './service-fixture.ts'

const owner: VerifiedPerson = { provider: 'feishu', appId: 'app', tenantId: 'tenant-a', family: 'open_id', value: 'ou_owner' }
const reader: VerifiedPerson = { ...owner, value: 'ou_reader' }
const route: BoundAssistantRoute = { assistantId: 'assistant-a', chatId: 'oc_dm', projectCode: 'project-a', person: owner }

function reason(decision: TaskToolDecision): string {
  if (decision.kind !== 'deny') throw new Error('expected a denial')
  return decision.reason
}

function command(overrides: Partial<TaskCommand> = {}): TaskCommand {
  return {
    operation: 'new', deliveryKey: 'delivery-1', requestId: 'request-1', prompt: 'im-op:new',
    person: owner, assistantId: route.assistantId, projectCode: route.projectCode, audienceChatId: route.chatId,
    ...overrides,
  }
}

async function openFixture() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-im-task-'))
  const source = join(root, 'source')
  const publish = join(root, 'publish')
  await mkdir(source, { recursive: true })
  await writeFile(join(source, 'guidelines.md'), 'guidelines v1\n', { mode: 0o644 })
  const ctx = new Context()
  await ctx.plugin(Storage)
  const sqlite = new SqliteStorageBackend({ path: join(root, 'tasks.sqlite'), journalMode: 'wal' })
  const unregister = ctx.storage.backend.register('tasks', sqlite)
  const facility = new DomainFacility(ctx, { backend: 'tasks', routes: {} })
  const domain = await facility.open(taskDomainSpec)
  const share = { projectCode: route.projectCode, sourcePath: source, publishRoot: publish, owners: [owner], readers: [reader], guidelinesFile: 'guidelines.md' }
  const authority = await TaskAuthority.open(domain, route, share)
  let released = false
  const close = async () => {
    if (!released) {
      released = true
      await domain.close()
      await sqlite.close()
      unregister()
    }
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
  return { root, source, publish, ctx, sqlite, unregister, facility, domain, share, authority, close, release: async () => {
    if (released) return
    released = true
    await domain.close()
    await sqlite.close()
    unregister()
  } }
}

describe('private task authority', () => {
  it('rejects ambiguous identity and a mismatched grant, target, project or audience', () => {
    expect(() => authorizePrivateTask({ ...command(), person: { displayName: 'Ada' }, route, grant: 'owner' })).toThrow(TaskAdmissionError)
    expect(() => authorizePrivateTask({ ...command(), person: { ...owner, family: 'user_id' }, route, grant: 'owner' })).toThrow(/bound private route/)
    expect(() => authorizePrivateTask({ ...command(), assistantId: 'other', route, grant: 'owner' })).toThrow(/Assistant/)
    expect(() => authorizePrivateTask({ ...command(), projectCode: 'other', route, grant: 'owner' })).toThrow(/Project/)
    expect(() => authorizePrivateTask({ ...command(), audienceChatId: 'other', route, grant: 'owner' })).toThrow(/Audience/)
    expect(() => authorizePrivateTask({ ...command(), route, grant: 'absent' })).toThrow(/not current/)
    expect(() => authorizePrivateTask({ ...command(), person: { provider: 'feishu', appId: 'app' }, route, grant: 'owner' })).toThrow(/identifier family/)
  })

  it('reserves one task before session creation and keeps those ids across a failed provision', async () => {
    const fx = await openFixture()
    try {
      await fx.authority.execute(command({ operation: 'refresh' }))
      let calls = 0
      await expect(fx.authority.provision(command(), async () => {
        calls += 1
        throw new Error('process stopped during provisioning')
      })).rejects.toThrow('process stopped')
      const reserved = fx.authority.get('delivery-1')
      expect(reserved?.state).toBe('reserved')
      expect(calls).toBe(1)
      const created = await fx.authority.provision(command(), async (task) => {
        calls += 1
        expect(task.taskId).toBe(reserved?.taskId)
        expect(task.sessionId).toBe(reserved?.sessionId)
      })
      expect(created.state).toBe('provisioned')
      expect(calls).toBe(2)
      await fx.authority.provision(command(), async () => { calls += 1 })
      expect(calls).toBe(2)
      expect(fx.authority.get('delivery-1')?.taskId).toBe(reserved?.taskId)
    } finally { await fx.close() }
  })

  it('recovers the same ids from a reopened database', async () => {
    const fx = await openFixture()
    try {
      await fx.authority.execute(command({ operation: 'refresh' }))
      const created = await fx.authority.provision(command(), async () => undefined)
      await fx.release()
      const sqlite = new SqliteStorageBackend({ path: join(fx.root, 'tasks.sqlite'), journalMode: 'wal' })
      const unregister = fx.ctx.storage.backend.register('tasks-reopen', sqlite)
      const domain = await new DomainFacility(fx.ctx, { backend: 'tasks-reopen', routes: {} }).open(taskDomainSpec)
      const recovered = await TaskAuthority.open(domain, route, fx.share)
      expect(recovered.get('delivery-1')).toMatchObject({ taskId: created.taskId, sessionId: created.sessionId, state: 'provisioned' })
      const replayed = await recovered.execute(command({ operation: 'refresh' }))
      expect(replayed).toMatchObject({ kind: 'refresh', version: { version: 'v1' } })
      await domain.close()
      await sqlite.close()
      unregister()
    } finally { await fx.close() }
  })

  it('does not replay an unknown send and suppresses a revoked send', async () => {
    const fx = await openFixture()
    try {
      await fx.authority.execute(command({ operation: 'refresh' }))
      const task = await fx.authority.provision(command(), async () => undefined)
      const lost = await fx.authority.execute(command({ operation: 'send', taskId: task.taskId, confirmation: 'lost' }))
      expect(lost).toMatchObject({ kind: 'send', status: 'unknown', replayed: false })
      const stored = fx.authority.get(task.deliveryKey)
      const again = await fx.authority.execute(command({ operation: 'send', taskId: task.taskId, confirmation: 'confirmed' }))
      expect(again).toMatchObject({ kind: 'send', status: 'unknown', replayed: false })
      expect(fx.authority.get(task.deliveryKey)?.updatedAt).toBe(stored?.updatedAt)
      const other = await fx.authority.provision(command({ deliveryKey: 'delivery-2', requestId: 'request-2' }), async () => undefined)
      const unrelated = await fx.authority.execute(command({
        operation: 'send', deliveryKey: 'delivery-2', requestId: 'request-send-2', taskId: other.taskId, confirmation: 'pending',
      }))
      expect(unrelated).toMatchObject({ kind: 'send', status: 'pending' })
      expect(fx.authority.get('delivery-1')?.deliverySends['delivery-1']).toMatchObject({ status: 'unknown' })
      await fx.authority.revoke(owner)
      const continued = command({ operation: 'continue', deliveryKey: 'delivery-3', requestId: 'request-3', taskId: other.taskId })
      await expect(fx.authority.provision(continued, async () => undefined)).rejects.toThrow(/not current/)
      const suppressed = await fx.authority.execute(command({ operation: 'send', deliveryKey: 'send-2', requestId: 'request-send', taskId: other.taskId }))
      expect(suppressed).toMatchObject({ kind: 'send', status: 'suppressed', reason: 'grant revoked', replayed: false })
    } finally { await fx.close() }
  })

  it('pins new tasks to the latest snapshot and keeps a resumed task on its original version', async () => {
    const fx = await openFixture()
    try {
      const first = await fx.authority.execute(command({ operation: 'refresh', deliveryKey: 'refresh-v1', requestId: 'refresh-1' }))
      if (first.kind !== 'refresh') throw new Error('expected refresh')
      const replay = await fx.authority.execute(command({ operation: 'refresh', deliveryKey: 'refresh-v1', requestId: 'refresh-1' }))
      expect(replay).toMatchObject({ kind: 'refresh', version: first.version })
      await expect(fx.authority.execute(command({
        operation: 'refresh', deliveryKey: 'refresh-v1', requestId: 'refresh-other',
      }))).rejects.toThrow(/already reserved/)
      const publisher = new ProjectPublisher(fx.share)
      await cp(first.version.path, join(fx.publish, 'versions', 'v2'), { recursive: true })
      const adopted = await publisher.ensureVersion(owner, [personKey(owner)], 'v2')
      expect(adopted.version).toBe('v2')
      expect((await readFile(join(fx.publish, 'current'), 'utf8')).trim()).toBe('v2')
      await writeFile(join(fx.publish, 'current'), 'v1')
      await rm(join(fx.publish, 'versions', 'v2'), { recursive: true, force: true })
      const pinned = await fx.authority.provision(command(), async () => undefined)
      expect(pinned.snapshotVersion).toBe(first.version.version)
      await symlink(fx.root, join(fx.source, 'escape'))
      await expect(fx.authority.execute(command({
        operation: 'refresh', deliveryKey: 'refresh-link', requestId: 'refresh-2',
      }))).resolves.toEqual({ kind: 'refresh_failed' })
      await rm(join(fx.source, 'escape'))
      await writeFile(join(fx.publish, '.refresh.lock'), 'held')
      await expect(fx.authority.execute(command({
        operation: 'refresh', deliveryKey: 'refresh-locked', requestId: 'refresh-locked',
      }))).rejects.toThrow(/already running/)
      await rm(join(fx.publish, '.refresh.lock'))
      expect((await readFile(join(fx.publish, 'current'), 'utf8')).trim()).toBe(first.version.version)
      await writeFile(join(fx.source, 'guidelines.md'), 'guidelines v2\n')
      const second = await fx.authority.execute(command({
        operation: 'refresh', deliveryKey: 'refresh-v2', requestId: 'refresh-3',
      }))
      if (second.kind !== 'refresh') throw new Error('expected refresh')
      const resumed = await fx.authority.provision(command({
        operation: 'continue', deliveryKey: 'delivery-2', requestId: 'request-2', taskId: pinned.taskId,
      }), async () => undefined)
      expect(resumed.snapshotVersion).toBe(first.version.version)
      expect(resumed.sessionId).toBe(pinned.sessionId)
      const later = await fx.authority.provision(command({ deliveryKey: 'delivery-3', requestId: 'request-3' }), async () => undefined)
      expect(later.snapshotVersion).toBe(second.version.version)
      expect(later.snapshotVersion).not.toBe(pinned.snapshotVersion)
      const sibling = join(second.version.path, 'guidelines.md')
      await expect(confineTaskPath({ snapshotPath: pinned.snapshotPath, draftPath: pinned.draftPath }, sibling, 'read')).rejects.toThrow(/outside this task/)
      await expect(confineTaskPath({ snapshotPath: pinned.snapshotPath, draftPath: pinned.draftPath }, later.draftPath, 'read')).rejects.toThrow(/outside this task/)
      await expect(confineTaskPath({ snapshotPath: pinned.snapshotPath, draftPath: pinned.draftPath }, join(pinned.snapshotPath, 'guidelines.md'), 'write')).rejects.toThrow(/outside this task/)
      const link = join(pinned.draftPath, 'linked-sibling')
      await symlink(sibling, link)
      await expect(confineTaskPath({ snapshotPath: pinned.snapshotPath, draftPath: pinned.draftPath }, link, 'read')).rejects.toThrow(/outside this task/)
      const note = join(pinned.draftPath, 'note.txt')
      await expect(confineTaskPath({ snapshotPath: pinned.snapshotPath, draftPath: pinned.draftPath }, note, 'write')).resolves.toBe(join(await realpath(pinned.draftPath), 'note.txt'))
      const allowed = await decideTaskTool({ snapshotPath: pinned.snapshotPath, draftPath: pinned.draftPath }, 'read', { file_path: join(pinned.snapshotPath, 'guidelines.md') })
      const denied = await decideTaskTool({ snapshotPath: pinned.snapshotPath, draftPath: pinned.draftPath }, 'read', { file_path: sibling })
      const asked = await decideTaskTool({ snapshotPath: pinned.snapshotPath, draftPath: pinned.draftPath }, 'ask_user_question', { questions: [] })
      expect(asked.kind).toBe('allow')
      const shell = await decideTaskTool({ snapshotPath: pinned.snapshotPath, draftPath: pinned.draftPath }, 'bash', { command: 'cat guidelines.md' })
      const patch = await decideTaskTool({ snapshotPath: pinned.snapshotPath, draftPath: pinned.draftPath }, 'apply_patch', { input: `*** Update File: ${sibling}\n` })
      const relative = await decideTaskTool({ snapshotPath: pinned.snapshotPath, draftPath: pinned.draftPath, cwd: pinned.draftPath }, 'write', { file_path: 'nested/note.txt' })
      const escaped = await decideTaskTool({ snapshotPath: pinned.snapshotPath, draftPath: pinned.draftPath, cwd: pinned.draftPath }, 'read', { file_path: '../secret.txt' })
      const search = await decideTaskTool({ snapshotPath: pinned.snapshotPath, draftPath: pinned.draftPath }, 'grep', { path: 'note.txt' })
      const many = await decideTaskTool({ snapshotPath: pinned.snapshotPath, draftPath: pinned.draftPath, cwd: pinned.draftPath }, 'read', { file_path: 'note.txt', paths: [sibling] })
      expect(allowed).toEqual({ kind: 'allow' })
      expect(relative).toEqual({ kind: 'allow' })
      expect(reason(escaped)).toContain('outside this task')
      expect(reason(many)).toContain('outside this task')
      expect(reason(search)).toContain('does not allow')
      expect(reason(patch)).toContain('does not allow')
      expect(reason(denied)).toContain('outside this task')
      expect(reason(shell)).toContain('does not allow')
      expect((await readFile(join(pinned.snapshotPath, 'guidelines.md'), 'utf8')).includes('guidelines v1')).toBe(true)
    } finally { await fx.close() }
  })

  it('lets a reader start work and refuses that same person a refresh', async () => {
    const fx = await openFixture()
    try {
      const readerRoute: BoundAssistantRoute = { ...route, person: reader }
      const authority = await TaskAuthority.open(fx.domain, readerRoute, fx.share)
      await fx.authority.execute(command({ operation: 'refresh' }))
      await expect(authority.execute(command({ operation: 'refresh', person: reader, requestId: 'reader-refresh' }))).rejects.toThrow(/owner/)
      await expect(authority.revoke(reader)).rejects.toThrow(/owner/)
      const task = await authority.provision(command({ person: reader, deliveryKey: 'reader-delivery', requestId: 'reader-request' }), async () => undefined)
      expect(task.state).toBe('provisioned')
    } finally { await fx.close() }
  })
})

describe('private task admission', () => {
  it('uses the reserved session, recovers a provisioning crash and does not replay a duplicate', async () => {
    const f = await createServiceFixture()
    const root = f.directory
    const source = join(root, 'source')
    const publish = join(root, 'publish')
    await mkdir(source, { recursive: true })
    await writeFile(join(source, 'guidelines.md'), 'guidelines v1\n')
    const tasks = await TaskAuthority.open(await f.facility.open(taskDomainSpec), route, {
      projectCode: route.projectCode, sourcePath: source, publishRoot: publish, owners: [owner], readers: [reader], guidelinesFile: 'guidelines.md',
    })
    const runtime = new TenantRuntimeService({ ...f.runtime.config, maxActiveDeliveries: 4 }, f.receipts, f.provider, tasks)
    const deliveryKey = JSON.stringify(['feishu', 'app', 'tenant-a', 'oc_dm', 'ou_owner', 'event-1', 'open_id', 'p2p'])
    const input = { id: 'submit-1', type: 'submit_delivery' as const, deliveryKey, requestId: 'request-1', operatorId: 'operator-a', prompt: 'im-op:new', sessionId: null }
    try {
      await tasks.execute(command({ operation: 'refresh' }))
      const original = f.provider.getOrCreateAgent.bind(f.provider)
      let attempts = 0
      f.provider.getOrCreateAgent = async (key, operator, signal, reserved, cwd) => {
        attempts += 1
        if (attempts === 1) throw new Error('process stopped during provisioning')
        return original(key, operator, signal, reserved, cwd)
      }
      await expect(runtime.handleSubmitDelivery(input)).rejects.toThrow('process stopped')
      const reserved = tasks.get(deliveryKey)
      expect(reserved?.state).toBe('reserved')
      expect(f.receipts.getReceipt(deliveryKey)).toBeUndefined()
      expect(f.handles.size).toBe(0)
      const lookup = await runtime.handleGetDelivery({ id: 'reserved', type: 'get_delivery', deliveryKey })
      expect(lookup.reconciliation).toMatchObject({ state: 'reserved', sessionId: reserved?.sessionId })
      const admitted = await runtime.handleSubmitDelivery(input)
      expect(admitted.sessionId).toBe(reserved?.sessionId)
      expect(tasks.get(deliveryKey)?.state).toBe('provisioned')
      const duplicate = await runtime.handleSubmitDelivery({ ...input, id: 'submit-2' })
      expect(duplicate.sessionId).toBe(admitted.sessionId)
      await vi.waitFor(() => { expect(f.adapter.calls).toBe(1) })
      const plainKey = JSON.stringify(['feishu', 'app', 'tenant-a', 'oc_dm', 'ou_owner', 'event-plain', 'open_id', 'p2p'])
      const plain = await runtime.handleSubmitDelivery({ ...input, id: 'plain', deliveryKey: plainKey, requestId: 'plain', prompt: 'hello' })
      expect(tasks.get(plainKey)).toBeUndefined()
      expect(plain.sessionId).not.toBe(admitted.sessionId)
      await vi.waitFor(async () => {
        const result = await runtime.handleGetDelivery({ id: 'plain-get', type: 'get_delivery', deliveryKey: plainKey })
        expect(result.reconciliation).toMatchObject({ state: 'completed' })
      })
      await expect(runtime.handleSubmitDelivery({ ...input, id: 'legacy', deliveryKey: JSON.stringify(['feishu', 'app', 'tenant-a', 'oc_dm', 'ou_owner', 'event-legacy']), requestId: 'legacy' })).rejects.toThrow(/Private conversation required/)
      await expect(runtime.handleSubmitDelivery({ ...input, id: 'other', deliveryKey: JSON.stringify(['feishu', 'app', 'tenant-a', 'oc_dm', 'ou_other', 'event-other', 'open_id', 'p2p']), requestId: 'other' })).rejects.toThrow(/bound private route/)
      await expect(runtime.handleSubmitDelivery({ ...input, id: 'family', deliveryKey: JSON.stringify(['feishu', 'app', 'tenant-a', 'oc_dm', 'ou_owner', 'event-family', 'user_id', 'p2p']), requestId: 'family' })).rejects.toThrow(/Identifier family required/)
      const callsBeforeOrphan = f.adapter.calls
      const orphanKey = JSON.stringify(['feishu', 'app', 'tenant-a', 'oc_dm', 'ou_owner', 'event-orphan', 'open_id', 'p2p'])
      await f.receipts.recordAdmitting({ deliveryKey: orphanKey, sessionId: admitted.sessionId, requestId: 'orphan-request', operatorId: 'operator-a' })
      await runtime.handleSubmitDelivery({ ...input, id: 'orphan', deliveryKey: orphanKey, requestId: 'orphan-request', prompt: 'im-op:new' })
      expect(f.adapter.calls).toBe(callsBeforeOrphan)
      const multiKey = JSON.stringify(['feishu', 'app', 'tenant-a', 'oc_dm', 'ou_owner', 'event-multi', 'p2p', 'ou_owner', 'usr_other', 'on_other'])
      const multi = await runtime.handleSubmitDelivery({ ...input, id: 'multi', deliveryKey: multiKey, requestId: 'multi', prompt: 'im-op:new' })
      expect(multi.sessionId).not.toBe(admitted.sessionId)
      expect(f.handles.size).toBe(3)
      await vi.waitFor(async () => {
        const result = await runtime.handleGetDelivery({ id: 'get', type: 'get_delivery', deliveryKey })
        expect(result.reconciliation).toMatchObject({ state: 'completed' })
      })
      await writeFile(join(source, 'guidelines.md'), 'guidelines v2\n')
      const refreshed = await tasks.execute(command({ operation: 'refresh', deliveryKey: 'refresh-v2', requestId: 'refresh-runtime' }))
      if (refreshed.kind !== 'refresh') throw new Error('expected refresh')
      const continued = await runtime.handleSubmitDelivery({
        ...input, id: 'continue', deliveryKey: JSON.stringify(['feishu', 'app', 'tenant-a', 'oc_dm', 'ou_owner', 'event-2', 'open_id', 'p2p']),
        requestId: 'request-2', prompt: `im-op:continue ${reserved?.taskId}`,
      })
      expect(continued.sessionId).toBe(reserved?.sessionId)
      const stored: TaskRecord | undefined = tasks.get(deliveryKey)
      expect(stored?.snapshotVersion).toBe('v1')
      expect(stored?.snapshotVersion).not.toBe(refreshed.version.version)
      const next = await runtime.handleSubmitDelivery({
        ...input, id: 'next', deliveryKey: JSON.stringify(['feishu', 'app', 'tenant-a', 'oc_dm', 'ou_owner', 'event-3', 'open_id', 'p2p']),
        requestId: 'request-3', prompt: 'im-op:new',
      })
      expect(tasks.taskForSession(SessionId(next.sessionId))?.snapshotVersion).toBe(refreshed.version.version)
    } finally { await f.close() }
  })

  it('does not report an incomplete refresh and resumes it into a real snapshot', async () => {
    const f = await createServiceFixture()
    const root = f.directory
    const source = join(root, 'source')
    const publish = join(root, 'publish')
    await mkdir(source, { recursive: true })
    await writeFile(join(source, 'guidelines.md'), 'guidelines v1\n')
    const domain = await f.facility.open(taskDomainSpec)
    const tasks = await TaskAuthority.open(domain, route, {
      projectCode: route.projectCode, sourcePath: source, publishRoot: publish, owners: [owner], readers: [reader], guidelinesFile: 'guidelines.md',
    })
    const runtime = new TenantRuntimeService({ ...f.runtime.config, maxActiveDeliveries: 4 }, f.receipts, f.provider, tasks)
    const key = JSON.stringify(['feishu', 'app', 'tenant-a', 'oc_dm', 'ou_owner', 'event-partial', 'open_id', 'p2p'])
    try {
      await domain.table('publications').put(key, {
        deliveryKey: key, requestId: 'partial', baseVersion: null, version: 'v9', path: null, status: 'publishing',
      })
      expect(await tasks.readPublication(key)).toEqual({ state: 'incomplete' })
      const pending = await runtime.handleGetDelivery({ id: 'pending', type: 'get_delivery', deliveryKey: key })
      expect(pending.reconciliation).toEqual({ state: 'refresh_pending' })
      expect(JSON.stringify(pending)).not.toContain('v9')
      const routed = await runtime.handleRouteCommand({
        id: 'route', type: 'route_command', deliveryKey: key, requestId: 'partial', operatorId: 'operator-a', command: 'refresh',
      })
      expect(routed).toMatchObject({ status: 'completed', detail: 'v9' })
      expect(await readFile(join(publish, 'versions', 'v9', 'manifest.json'), 'utf8')).toContain('v9')
      const allowed = await runtime.handleAuthorizeResult({ id: 'allow', type: 'authorize_result', deliveryKey: key, sessionId: null })
      expect(allowed.decision).toBe('allow')
      await tasks.revoke(owner)
      const denied = await runtime.handleAuthorizeResult({ id: 'deny', type: 'authorize_result', deliveryKey: key, sessionId: null })
      expect(denied.decision).toBe('deny')
    } finally { await f.close() }
  })

  it('returns one durable, owner-only failure notice when a project import cannot read its guidelines', async () => {
    const f = await createServiceFixture()
    const source = join(f.directory, 'source')
    await mkdir(source, { recursive: true })
    const domain = await f.facility.open(taskDomainSpec)
    const tasks = await TaskAuthority.open(domain, route, {
      projectCode: route.projectCode, sourcePath: source, publishRoot: join(f.directory, 'publish'),
      owners: [owner], readers: [reader], guidelinesFile: 'guidelines.md',
    })
    const runtime = new TenantRuntimeService(f.runtime.config, f.receipts, f.provider, tasks)
    const key = JSON.stringify(['feishu', 'app', 'tenant-a', 'oc_dm', 'ou_owner', 'refresh-fails', 'open_id', 'p2p'])
    const request = { id: 'route', type: 'route_command' as const, deliveryKey: key,
      requestId: 'refresh-fails', operatorId: 'operator-a', command: 'refresh' as const }
    try {
      const result = await runtime.handleRouteCommand(request)
      expect(result.status).toBe('completed')
      expect(result.detail).toContain('导入失败')
      expect(result.detail).not.toContain(f.directory)
      expect(await tasks.currentSnapshot()).toBeUndefined()

      await writeFile(join(source, 'guidelines.md'), 'repaired')
      expect(await runtime.handleRouteCommand(request)).toEqual(result)
      expect(await tasks.currentSnapshot()).toBeUndefined()
      const retryKey = JSON.stringify(['feishu', 'app', 'tenant-a', 'oc_dm', 'ou_owner', 'refresh-retry', 'open_id', 'p2p'])
      expect(await runtime.handleRouteCommand({ ...request, deliveryKey: retryKey, requestId: 'refresh-retry' }))
        .toMatchObject({ status: 'completed', detail: 'v1' })
      const authorize = { id: 'allow', type: 'authorize_result' as const, deliveryKey: key, sessionId: null }
      expect((await runtime.handleAuthorizeResult(authorize)).decision).toBe('allow')
      await tasks.revoke(owner)
      expect((await runtime.handleAuthorizeResult(authorize)).decision).toBe('deny')
    } finally { await f.close() }
  })

  it('reconciles Stage 2 durable grants on Stage 3 boot, guards sole owner, and supports add/remove/restore with retained tasks', async () => {
    const fx = await openFixture()
    const reader2 = { ...reader, value: 'ou_reader_2' }
    const reader3 = { ...reader, value: 'ou_reader_3' }
    const readerKey = personKey(reader)
    const ownerKey = personKey(owner)
    try {
      // Seed a retained private task for reader before any grant changes.
      await fx.authority.execute(command({ operation: 'refresh', deliveryKey: 'ref-1', requestId: 'req-ref-1' }))
      const readerTasks = await TaskAuthority.open(
        fx.domain,
        route,
        { ...fx.share, owners: [owner], readers: [reader] },
        [{ personKey: readerKey, chatId: 'oc_reader_dm' }],
      )
      const retained = await readerTasks.provision(
        command({
          operation: 'new', deliveryKey: 'del-reader-1', requestId: 'req-reader-1',
          person: reader, audienceChatId: 'oc_reader_dm',
        }),
        async () => undefined,
      )
      expect(readerTasks.accessAllowed(retained)).toBe(true)

      // Boot upgrade from Stage 2 -> Stage 3 enrolls reader2 without touching SQLite internals.
      const upgraded = await TaskAuthority.open(
        fx.domain,
        route,
        { ...fx.share, owners: [owner], readers: [reader, reader2] },
        [{ personKey: readerKey, chatId: 'oc_reader_dm' }],
        { reconcileConfiguredGrants: true },
      )
      expect(upgraded.roleInProject(reader)).toBe('reader')
      expect(upgraded.roleInProject(reader2)).toBe('reader')
      expect(upgraded.accessAllowed(retained)).toBe(true)

      // Sole owner cannot be revoked via revokeMemberKey, and non-owners cannot revoke or enroll.
      await expect(upgraded.revokeMemberKey(owner, ownerKey)).rejects.toThrow(/sole project owner/)
      await expect(upgraded.revokeMemberKey(reader, personKey(reader2))).rejects.toThrow(/owner/)
      await expect(upgraded.enrollReader(reader, reader3)).rejects.toThrow(/owner/)

      // Owner revokes reader -> retained task stays in store, read-time accessAllowed turns false, and restart preserves revocation!
      expect(await upgraded.revokeMemberKey(owner, readerKey)).toBe(true)
      expect(upgraded.roleInProject(reader)).toBe('absent')
      expect(upgraded.get('del-reader-1')?.taskId).toBe(retained.taskId)
      expect(upgraded.accessAllowed(retained)).toBe(false)

      const restarted = await TaskAuthority.open(
        fx.domain,
        route,
        { ...fx.share, owners: [owner], readers: [reader, reader2] },
        [{ personKey: readerKey, chatId: 'oc_reader_dm' }],
        { reconcileConfiguredGrants: true },
      )
      expect(restarted.roleInProject(reader)).toBe('absent')
      expect(restarted.accessAllowed(retained)).toBe(false)

      // Owner restores reader -> read-time access immediately restored on retained task!
      const restored = await restarted.enrollReader(owner, reader)
      expect(restored).toEqual({ changed: true, restored: true, personKey: readerKey })
      expect(restarted.roleInProject(reader)).toBe('reader')
      expect(restarted.accessAllowed(retained)).toBe(true)

      // Config removal removes reader2 on boot; config re-add restores reader2 cleanly.
      const removedByConfig = await TaskAuthority.open(
        fx.domain,
        route,
        { ...fx.share, owners: [owner], readers: [reader] },
        [{ personKey: readerKey, chatId: 'oc_reader_dm' }],
        { reconcileConfiguredGrants: true },
      )
      expect(removedByConfig.roleInProject(reader2)).toBe('absent')
      expect(removedByConfig.roleInProject(reader)).toBe('reader')

      const restoredByConfig = await TaskAuthority.open(
        fx.domain,
        route,
        { ...fx.share, owners: [owner], readers: [reader, reader2] },
        [{ personKey: readerKey, chatId: 'oc_reader_dm' }],
        { reconcileConfiguredGrants: true },
      )
      expect(restoredByConfig.roleInProject(reader2)).toBe('reader')
      expect(restoredByConfig.currentGrantSnapshot(owner)).toEqual({
        owners: [ownerKey],
        readers: [readerKey, personKey(reader2)],
        revokedReaders: [],
      })

      // Boot reconciliation rejects empty owners list.
      await expect(TaskAuthority.open(
        fx.domain,
        route,
        { ...fx.share, owners: [], readers: [reader] },
        [],
        { reconcileConfiguredGrants: true },
      )).rejects.toThrow(/at least one owner/)
    } finally { await fx.close() }
  })
})
