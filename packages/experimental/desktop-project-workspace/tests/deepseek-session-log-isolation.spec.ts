/**
 * Real-composition regression tests verifying that rejected private/project
 * mentions never enter pending session history or any official DeepSeek request
 * field (`messages`, `system`, `dsh_session_log`) while genuine committed events
 * continue to stream with contiguous sequence numbers across live and cold turns.
 */

import { createServer, type Server } from 'node:http'
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import AgentDefaultModelConfig from '@deepseek-ai/dsh-agent-default-model'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentPresetRegistry from '@deepseek-ai/dsh-agent-preset-registry'
import SessionController, { type SessionRequestId } from '@deepseek-ai/dsh-api-session-controller'
import { brandString } from '@deepseek-ai/dsh-brand'
import DeepSeekLlmApiExtensionRegistry from '@deepseek-ai/dsh-deepseek-llm-api-extensions'
import DesktopAskKnowledge from '@deepseek-ai/dsh-experimental-desktop-ask-knowledge'
import SandboxedFileSystem from '@deepseek-ai/dsh-fs-sandbox'
import * as LlmDeepSeek from '@deepseek-ai/dsh-llm-deepseek-api-key'
import PermissionPresetService from '@deepseek-ai/dsh-permission-presets'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import type { SessionId } from '@deepseek-ai/dsh-session'
import * as SessionLogDeepSeek from '@deepseek-ai/dsh-session-log-deepseek'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionQueryEngine from '@deepseek-ai/dsh-session-query'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageSqlite from '@deepseek-ai/dsh-storage-sqlite'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import { installFakeSidecar } from '../../desktop-ask-knowledge/tests/helpers/install-sidecar.ts'
import DesktopProjectWorkspaceProvider from '../src/index.ts'

interface CapturedDeepSeekPayload {
  readonly model?: string
  readonly messages?: readonly unknown[]
  readonly system?: unknown
  readonly dsh_session_log?: {
    readonly afterSeq: number
    readonly throughSeq: number
    readonly events: readonly { readonly seq: number; readonly type: string; readonly data: unknown }[]
  }
  readonly [key: string]: unknown
}

const tempRoots: string[] = []
const contexts: Context[] = []
const servers: Server[] = []

afterEach(async () => {
  vi.unstubAllEnvs()
  for (const ctx of contexts.splice(0).reverse()) {
    await ctx.fiber.dispose()
  }
  for (const server of servers.splice(0)) {
    server.closeAllConnections()
    await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
  }
  for (const dir of tempRoots.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

async function startSyntheticDeepSeekServer(): Promise<{
  readonly baseURL: string
  readonly payloads: CapturedDeepSeekPayload[]
}> {
  const payloads: CapturedDeepSeekPayload[] = []
  const server = createServer((req, res) => {
    void (async () => {
      if (!req.url?.endsWith('/messages')) {
        res.writeHead(404).end('not found')
        return
      }
      let raw = ''
      for await (const chunk of req) raw += String(chunk)
      const payload = JSON.parse(raw) as CapturedDeepSeekPayload
      payloads.push(payload)
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const sendEvent = (data: Record<string, unknown>): void => {
        res.write(`event: ${String(data['type'])}\ndata: ${JSON.stringify(data)}\n\n`)
      }
      sendEvent({
        type: 'message_start',
        message: {
          id: `synthetic-msg-${payloads.length}`,
          type: 'message',
          role: 'assistant',
          model: payload.model ?? 'deepseek-chat',
          content: [],
          usage: { input_tokens: 12, output_tokens: 0 },
        },
      })
      sendEvent({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
      sendEvent({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: `Ack ${payloads.length}.` } })
      sendEvent({ type: 'content_block_stop', index: 0 })
      sendEvent({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 6 } })
      sendEvent({ type: 'message_stop' })
      res.end()
    })()
  })
  servers.push(server)
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const address = server.address()
  if (address === null || typeof address === 'string') {
    throw new Error('failed to bind loopback synthetic DeepSeek server')
  }
  return { baseURL: `http://127.0.0.1:${address.port}`, payloads }
}

async function bootOfficialDeepSeekHost(options: {
  readonly dshHome: string
  readonly workspaceRoot: string
  readonly baseURL: string
  readonly compression: 'zstd' | 'none'
  readonly mountAskKnowledge?: boolean
  readonly sidecarHome?: string
  readonly mountProjectWorkspace?: boolean
}): Promise<Context> {
  const ctx = new Context()
  contexts.push(ctx)
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(Loader)
  await ctx.plugin(Storage)
  await ctx.plugin(StorageSqlite, { path: join(options.dshHome, 'storage.sqlite') })
  await ctx.plugin(StorageDomain, { backend: 'sqlite', routes: {} })
  await ctx.plugin(JsonlSessionPersistence, {
    root: join(options.dshHome, 'sessions'),
    compression: options.compression,
  })
  await ctx.plugin(WorkspaceRegistry)
  await ctx.plugin(ApprovalService, { policy: 'never' })
  await ctx.plugin(SandboxPolicyService, { mode: 'read-only', workspaceRoot: options.workspaceRoot })
  await ctx.plugin(SandboxedFileSystem, { cwd: options.workspaceRoot })
  ctx.provide('shell', { sandboxMode: 'read-only' } as never)
  ctx.provide('sandbox', {
    confine: async (argv: readonly string[]) => ({
      argv: [...argv],
      enforcement: 'full' as const,
      denialSignatures: [],
      runnerFailureRules: [],
    }),
  } as never)
  await ctx.plugin(PermissionPresetService, {
    defaultPreset: 'read-only',
    presets: {
      'read-only': { sandbox: 'read-only', approval: 'never' },
      'workspace-write': { sandbox: 'workspace-write', approval: 'never' },
      'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' },
    },
  })
  await ctx.plugin(DeepSeekLlmApiExtensionRegistry)
  await ctx.plugin(SessionLogDeepSeek, { enabled: true })
  await ctx.plugin(LlmDeepSeek, {
    baseURL: options.baseURL,
    thinking: 'disabled',
    retryPolicy: { mode: 'normal', maxRetries: 0 },
  })
  await ctx.plugin(AgentDefaultModelConfig, { provider: 'deepseek-official', model: 'deepseek-chat' })
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(AgentPresetRegistry, { default: 'standard' })
  await ctx.agentPresets.register({ id: 'standard', name: 'Standard', plugins: [] })
  await ctx.plugin(TypertRegistry)
  class OfficialTestSessionQuery extends SessionQueryEngine {
    override searchSessions(): Promise<never> { return Promise.reject(new Error('unused')) }
    override searchEvents(): Promise<never> { return Promise.reject(new Error('unused')) }
  }
  new OfficialTestSessionQuery(ctx)
  ctx.provide('attachments', {
    admitPromptContent: async (content: unknown) => content,
    imageLimits: {
      maxImageBytes: 1_048_576,
      maxImagesPerMessage: 4,
      maxMessageImageBytes: 4_194_304,
      maxImagePixels: 4_000_000,
      maxImageDimension: 4096,
      mediaTypes: ['image/png'],
    },
  } as never)
  ctx.provide('fileUploads', {
    registerAgentResolver: () => () => {},
    resolve: () => undefined,
    bindPrompt: () => ({ commit() {}, [Symbol.dispose]() {} }),
    retirePrompt: () => {},
  } as never)
  if (options.mountAskKnowledge) {
    const sidecarHome = options.sidecarHome ?? join(options.dshHome, 'sidecar')
    await ctx.plugin(DesktopAskKnowledge, {
      knowledgeHome: join(options.dshHome, 'ask-knowledge'),
      sidecarRuntimePath: sidecarHome,
    })
  }
  await ctx.plugin(SessionController, { nativeOpen: false })
  if (options.mountProjectWorkspace !== false) {
    await ctx.plugin(DesktopProjectWorkspaceProvider, { projectsRoot: join(options.dshHome, 'projects') })
  }
  return ctx
}

async function waitAgentIdle(ctx: Context, sessionId: SessionId): Promise<void> {
  const agent = ctx.agents.get(sessionId)
  if (agent === undefined || agent.status === 'idle') return
  await new Promise<void>((resolve) => {
    const off = ctx.on('agent/status', ({ agent: current, status }) => {
      if (current.id === agent.id && status === 'idle') {
        off()
        resolve()
      }
    })
  })
}

async function findSessionLogFile(sessionsRoot: string, sessionId: SessionId): Promise<string> {
  const found: string[] = []
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true })
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        await walk(full)
      } else if (
        (entry.name.endsWith('.jsonl') || entry.name.endsWith('.jsonl.zstd'))
        && full.includes(sessionId)
      ) {
        found.push(full)
      }
    }
  }
  await walk(sessionsRoot)
  expect(found).toHaveLength(1)
  return found[0] as string
}

function assertContiguousSessionLog(payload: CapturedDeepSeekPayload): void {
  const log = payload.dsh_session_log
  expect(log).toBeDefined()
  const events = log!.events
  expect(events.length).toBeGreaterThan(0)
  for (let i = 0; i < events.length; i += 1) {
    expect(events[i]?.seq).toBe(log!.afterSeq + 1 + i)
  }
  expect(events.at(-1)?.seq).toBe(log!.throughSeq)
}

describe('official DeepSeek provider + dsh_session_log atomic mention isolation', () => {
  it('never leaks rejected private mentions in messages, system, or dsh_session_log on EACCES, overlapping faults, or flush rejection while streaming genuine commits', async () => {
    vi.stubEnv('DEEPSEEK_API_KEY', 'synthetic-loopback-only')
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-deepseek-log-isolation-')))
    tempRoots.push(root)
    const dshHome = join(root, 'dsh-home')
    const folder = join(root, 'project-folder')
    await mkdir(dshHome, { recursive: true })
    await mkdir(folder, { recursive: true })
    await writeFile(join(folder, 'notes.md'), 'Original meeting notes BEFORE_REPLACEMENT_29087', 'utf8')

    const { baseURL, payloads } = await startSyntheticDeepSeekServer()

    // Test both Zstd (production default) and plain JSONL compression modes.
    for (const compression of ['zstd', 'none'] as const) {
      const modeHome = join(dshHome, compression)
      await mkdir(modeHome, { recursive: true })
      payloads.length = 0

      let ctx = await bootOfficialDeepSeekHost({
        dshHome: modeHome,
        workspaceRoot: folder,
        baseURL,
        compression,
      })
      const ws = await ctx.workspaceRegistry.create(folder, `Official DeepSeek ${compression}`)
      await ctx.desktopProjectWorkspace.updateBundle({
        workspaceId: ws.id,
        expectedRevision: 0,
        instructions: 'Style marker BASE_BRIEF_69231',
      })
      const baseCard = await ctx.desktopProjectWorkspace.createPlanCard({
        workspaceId: ws.id,
        expectedRevision: 0,
        title: 'Base private plan',
        description: 'BASE_PRIVATE_CARD_76931',
        isPrivate: true,
      })

      const created = await ctx.desktopProjectWorkspace.submitComposer({
        workspaceId: ws.id,
        title: 'Official provider task',
        isPrivate: true,
        prompt: `FIRST_PROJECT_TURN @资产:notes.md @待办:${baseCard.card.cardId}`,
      })
      expect(created.dispatched).toBe(true)
      const sessionId = created.sessionId
      await waitAgentIdle(ctx, sessionId)
      expect(payloads).toHaveLength(1)
      assertContiguousSessionLog(payloads[0] as CapturedDeepSeekPayload)
      expect(JSON.stringify(payloads[0])).toContain('BEFORE_REPLACEMENT_29087')
      expect(JSON.stringify(payloads[0])).toContain('BASE_PRIVATE_CARD_76931')

      const reboot = async (): Promise<void> => {
        await ctx.fiber.dispose()
        contexts.splice(contexts.indexOf(ctx), 1)
        ctx = await bootOfficialDeepSeekHost({
          dshHome: modeHome,
          workspaceRoot: folder,
          baseURL,
          compression,
        })
      }

      const followUpAndAssert = async (
        label: string,
        forbidden: readonly string[],
        expected: readonly string[],
      ): Promise<CapturedDeepSeekPayload> => {
        const before = payloads.length
        const res = await ctx.desktopProjectWorkspace.submitComposer({
          workspaceId: ws.id,
          sessionId,
          prompt: `Follow up ${label}`,
        })
        expect(res.dispatched).toBe(true)
        await waitAgentIdle(ctx, sessionId)
        expect(payloads).toHaveLength(before + 1)
        const captured = payloads[before] as CapturedDeepSeekPayload
        assertContiguousSessionLog(captured)
        const serialized = JSON.stringify(captured)
        expect(serialized).toContain('BEFORE_REPLACEMENT_29087')
        for (const marker of forbidden) {
          expect(serialized).not.toContain(marker)
        }
        for (const marker of expected) {
          expect(serialized).toContain(marker)
        }
        return captured
      }

      const forbidden: string[] = []
      const expected: string[] = []

      // 1. Cross-platform synthetic flush failure before atomic commit.
      {
        const flushSecret = `TASK_FLUSH_REJECT_${compression}_96311`
        forbidden.push(flushSecret)
        const overview = await ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
        const card = await ctx.desktopProjectWorkspace.createPlanCard({
          workspaceId: ws.id,
          expectedRevision: overview.plan.boardRevision,
          title: 'Flush fail card',
          description: flushSecret,
          isPrivate: true,
        })
        let flushCount = 0
        const offFlush = ctx.on('session/flush', (s) => {
          if (s.id === sessionId && ++flushCount === 2) {
            return Promise.reject(new Error('SYNTHETIC_FLUSH_FAIL'))
          }
          return undefined
        })
        const beforeCalls = payloads.length
        await expect(ctx.desktopProjectWorkspace.submitComposer({
          workspaceId: ws.id,
          sessionId,
          isPrivate: true,
          prompt: '',
          explicitMentions: [{ kind: 'todo', target: card.card.cardId }],
        })).rejects.toThrow(/SYNTHETIC_FLUSH_FAIL/)
        offFlush()
        expect(payloads).toHaveLength(beforeCalls)
        expect(JSON.stringify(ctx.sessions.get(sessionId)!.snapshotEvents())).not.toContain(flushSecret)

        await followUpAndAssert(`${compression}_flush_live`, forbidden, expected)
      }

      // 2. Real POSIX read-only disk EACCES (single failed mention save and overlapping double-fault)
      // verified against the official DeepSeek HTTP wire payload.
      if (process.platform !== 'win32' && process.getuid?.() !== 0) {
        const logPath = await findSessionLogFile(join(modeHome, 'sessions'), sessionId)
        const origMode = (await stat(logPath)).mode & 0o777

        // 2a. Single failed mention save on read-only log.
        const singleSecret = `TASK_SINGLE_${compression}_96311`
        forbidden.push(singleSecret)
        const ovSingle = await ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
        const singleCard = await ctx.desktopProjectWorkspace.createPlanCard({
          workspaceId: ws.id,
          expectedRevision: ovSingle.plan.boardRevision,
          title: 'Single fault private card',
          description: singleSecret,
          isPrivate: true,
        })
        const beforeSingle = payloads.length
        await chmod(logPath, 0o400)
        try {
          await expect(ctx.desktopProjectWorkspace.submitComposer({
            workspaceId: ws.id,
            sessionId,
            isPrivate: true,
            prompt: '',
            explicitMentions: [{ kind: 'todo', target: singleCard.card.cardId }],
          })).rejects.toThrow(/EACCES/)
        } finally {
          await chmod(logPath, origMode)
        }
        expect(payloads).toHaveLength(beforeSingle)
        const eventsAfterSingle = ctx.sessions.get(sessionId)!.snapshotEvents()
        expect(JSON.stringify(eventsAfterSingle)).not.toContain(singleSecret)
        expect(eventsAfterSingle.filter(e => e.type === 'project/mentions')).toHaveLength(1)

        await followUpAndAssert(`${compression}_single_live`, forbidden, expected)
        await followUpAndAssert(`${compression}_single_live_twice`, forbidden, expected)
        await reboot()
        await followUpAndAssert(`${compression}_single_cold`, forbidden, expected)

        // 2b. Overlapping double-fault on read-only log.
        const alphaSecret = `TASK_DOUBLE_ALPHA_${compression}_96311`
        const betaSecret = `TASK_DOUBLE_BETA_${compression}_96311`
        forbidden.push(alphaSecret, betaSecret)
        const ovA = await ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
        const cardA = await ctx.desktopProjectWorkspace.createPlanCard({
          workspaceId: ws.id,
          expectedRevision: ovA.plan.boardRevision,
          title: 'Double fault alpha',
          description: alphaSecret,
          isPrivate: true,
        })
        const ovB = await ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
        const cardB = await ctx.desktopProjectWorkspace.createPlanCard({
          workspaceId: ws.id,
          expectedRevision: ovB.plan.boardRevision,
          title: 'Double fault beta',
          description: betaSecret,
          isPrivate: true,
        })
        const beforeDouble = payloads.length
        await chmod(logPath, 0o400)
        try {
          const settled = await Promise.allSettled([
            ctx.desktopProjectWorkspace.submitComposer({
              workspaceId: ws.id,
              sessionId,
              isPrivate: true,
              prompt: '',
              explicitMentions: [{ kind: 'todo', target: cardA.card.cardId }],
            }),
            ctx.desktopProjectWorkspace.submitComposer({
              workspaceId: ws.id,
              sessionId,
              isPrivate: true,
              prompt: '',
              explicitMentions: [{ kind: 'todo', target: cardB.card.cardId }],
            }),
          ])
          expect(settled.every(r => r.status === 'rejected' && /EACCES/.test(String(r.reason)))).toBe(true)
        } finally {
          await chmod(logPath, origMode)
        }
        expect(payloads).toHaveLength(beforeDouble)
        await followUpAndAssert(`${compression}_double_live`, forbidden, expected)
        await reboot()
        await followUpAndAssert(`${compression}_double_cold`, forbidden, expected)
      }

      // 3. Genuine successful control saves still emit real project/mentions events in
      // BOTH runtime-context (`messages`) AND `dsh_session_log`, surviving cold reboot.
      {
        const savedAlpha = `TASK_SAVED_ALPHA_${compression}_96311`
        const savedBeta = `TASK_SAVED_BETA_${compression}_96311`
        expected.push(savedAlpha, savedBeta)
        const ov1 = await ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
        const c1 = await ctx.desktopProjectWorkspace.createPlanCard({
          workspaceId: ws.id,
          expectedRevision: ov1.plan.boardRevision,
          title: 'Saved alpha',
          description: savedAlpha,
          isPrivate: true,
        })
        const ov2 = await ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
        const c2 = await ctx.desktopProjectWorkspace.createPlanCard({
          workspaceId: ws.id,
          expectedRevision: ov2.plan.boardRevision,
          title: 'Saved beta',
          description: savedBeta,
          isPrivate: true,
        })
        const beforeControl = payloads.length
        const settled = await Promise.allSettled([
          ctx.desktopProjectWorkspace.submitComposer({
            workspaceId: ws.id,
            sessionId,
            isPrivate: true,
            prompt: '',
            explicitMentions: [{ kind: 'todo', target: c1.card.cardId }],
          }),
          ctx.desktopProjectWorkspace.submitComposer({
            workspaceId: ws.id,
            sessionId,
            isPrivate: true,
            prompt: '',
            explicitMentions: [{ kind: 'todo', target: c2.card.cardId }],
          }),
        ])
        expect(settled.every(r => r.status === 'fulfilled')).toBe(true)
        expect(payloads).toHaveLength(beforeControl)

        const controlLive = await followUpAndAssert(`${compression}_control_live`, forbidden, expected)
        const uploadedMentions = controlLive.dsh_session_log!.events.filter(e => e.type === 'project/mentions')
        expect(uploadedMentions).toHaveLength(2)
        expect(JSON.stringify(uploadedMentions)).toContain(savedAlpha)
        expect(JSON.stringify(uploadedMentions)).toContain(savedBeta)

        await followUpAndAssert(`${compression}_control_live_twice`, forbidden, expected)
        await reboot()
        await followUpAndAssert(`${compression}_control_cold`, forbidden, expected)
      }

      await ctx.fiber.dispose()
      contexts.splice(contexts.indexOf(ctx), 1)
    }
  })

  it('keeps adopted Ask Knowledge bindings atomic across SQLite contention (preflight and post-preflight), live EACCES, ordinary prompts, restarts, and duplicate-free retry', { timeout: 30_000 }, async () => {
    vi.stubEnv('DEEPSEEK_API_KEY', 'synthetic-loopback-only')
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-deepseek-kb-atomic-')))
    tempRoots.push(root)
    const dshHome = join(root, 'home')
    const sidecarHome = join(root, 'sidecar')
    const folder = join(root, 'workspace')
    await mkdir(dshHome, { recursive: true })
    await mkdir(folder, { recursive: true })
    await installFakeSidecar(sidecarHome)
    await writeFile(join(folder, 'brief.md'), 'MENTION_BRIEF_MARKER_4422', 'utf8')
    const { baseURL, payloads } = await startSyntheticDeepSeekServer()
    const sig = new AbortController().signal

    // 1. Pre-upgrade conversation with legacy ask-knowledge/bound (`libExisting`) before Project Workspace mounts.
    let ctx = await bootOfficialDeepSeekHost({
      dshHome,
      workspaceRoot: folder,
      baseURL,
      compression: 'none',
      mountAskKnowledge: true,
      sidecarHome,
      mountProjectWorkspace: false,
    })
    const ws = await ctx.workspaceRegistry.create(folder, 'Atomic KB Project')
    const libExisting = await ctx.askKnowledge.createLibrary({ displayName: 'EXISTING_LEGACY_KB_1100' })
    const libExtra = await ctx.askKnowledge.createLibrary({ displayName: 'EXTRA_EXISTING_KB_2200' })
    const libBundleNew = await ctx.askKnowledge.createLibrary({ displayName: 'REJECTED_BUNDLE_KB_4422' })
    const libBundleSecond = await ctx.askKnowledge.createLibrary({ displayName: 'REJECTED_BUNDLE_KB_5533' })
    const created = await ctx.sessionController.create({ workspaceId: ws.id })
    await ctx.sessionController.attachAskKnowledge({ sessionId: created.sessionId, libraryId: libExisting.id }, sig)
    await ctx.sessionController.prompt({
      sessionId: created.sessionId,
      requestId: brandString<SessionRequestId>('kb-atomic-init-1'),
      mode: 'queue',
      content: [{ type: 'text', text: 'Pre-upgrade turn with legacy bound KB' }],
    }, sig)
    await waitAgentIdle(ctx, created.sessionId)
    const renamedAdopted = await ctx.sessionController.create({ workspaceId: ws.id })
    await ctx.sessionController.attachAskKnowledge({ sessionId: renamedAdopted.sessionId, libraryId: libExisting.id, mode: 'append' }, sig)
    await ctx.sessionController.attachAskKnowledge({ sessionId: renamedAdopted.sessionId, libraryId: libExtra.id, mode: 'append' }, sig)
    await ctx.sessions.flush(ctx.sessions.get(renamedAdopted.sessionId)!)
    await ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(ctx), 1)

    const rebootWithProject = async (): Promise<void> => {
      if (contexts.includes(ctx)) {
        await ctx.fiber.dispose()
        contexts.splice(contexts.indexOf(ctx), 1)
      }
      ctx = await bootOfficialDeepSeekHost({
        dshHome,
        workspaceRoot: folder,
        baseURL,
        compression: 'none',
        mountAskKnowledge: true,
        sidecarHome,
        mountProjectWorkspace: true,
      })
    }

    await rebootWithProject()
    await ctx.desktopProjectWorkspace.updateBundle({
      workspaceId: ws.id,
      expectedRevision: 0,
      instructions: 'REJECTED_PROJECT_BRIEF_4422',
      knowledgeLibraryIds: [libExisting.id, libBundleNew.id, libBundleSecond.id],
    })

    const dbPath = join(dshHome, 'projects', `${ws.id}.sqlite`)
    const logPath = await findSessionLogFile(join(dshHome, 'sessions'), created.sessionId)

    const assertNoRejectedLeakOnDisk = async (): Promise<void> => {
      const diskRaw = await readFile(logPath, 'utf8')
      const diskEvents = diskRaw.trim().split('\n').slice(1).map(line => JSON.parse(line) as { type: string })
      expect(diskEvents.some(e => e.type === 'ask-knowledge/binding-appended')).toBe(false)
      expect(diskEvents.some(e => e.type === 'ask-knowledge/binding-removed')).toBe(false)
      expect(diskEvents.some(e => e.type === 'project/session-bound')).toBe(false)
      expect(diskEvents.some(e => e.type === 'project/mentions')).toBe(false)
      expect(diskRaw).not.toContain('REJECTED_BUNDLE_KB_4422')
      expect(diskRaw).not.toContain('REJECTED_BUNDLE_KB_5533')
      expect(diskRaw).not.toContain('REJECTED_PROJECT_BRIEF_4422')
      expect(diskRaw).not.toContain('MENTION_BRIEF_MARKER_4422')
    }

    // 2a. SQLite contention (preflight) while lazy-binding an adopted unbound session with configured KB bundle.
    {
      const lockDb = new DatabaseSync(dbPath)
      lockDb.exec('BEGIN IMMEDIATE')
      try {
        await expect(ctx.desktopProjectWorkspace.submitComposer({
          workspaceId: ws.id,
          sessionId: created.sessionId,
          prompt: 'Should fail on SQLite lock @asset:brief.md',
        })).rejects.toThrow(/database is locked/)
        // Check disk IMMEDIATELY while SQLite is still locked!
        await assertNoRejectedLeakOnDisk()
      } finally {
        lockDb.exec('ROLLBACK')
        lockDb.close()
      }
      const ov = await ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
      expect(ov.sessions.find(s => s.sessionId === created.sessionId)).toEqual(
        expect.objectContaining({ sessionId: created.sessionId, isPrivate: true, bundleRevision: null }),
      )
      expect(ov.activity.some(a => a.entityId === created.sessionId && a.kind === 'session_created')).toBe(false)
    }

    // 2b. Contention AFTER preflight: lock SQLite during session/flush right before recordProjectSession!
    {
      let postPreflightLock: DatabaseSync | undefined
      let flushCalls = 0
      const offLock = ctx.on('session/flush', (session) => {
        if (session.id === created.sessionId && ++flushCalls === 2) {
          postPreflightLock = new DatabaseSync(dbPath)
          postPreflightLock.exec('BEGIN IMMEDIATE')
        }
      })
      try {
        await expect(ctx.desktopProjectWorkspace.submitComposer({
          workspaceId: ws.id,
          sessionId: created.sessionId,
          prompt: 'Contention after preflight @asset:brief.md',
        })).rejects.toThrow(/database is locked/)
        await assertNoRejectedLeakOnDisk()
      } finally {
        offLock()
        if (postPreflightLock !== undefined) {
          postPreflightLock.exec('ROLLBACK')
          postPreflightLock.close()
        }
      }
      const liveSess = ctx.sessions.get(created.sessionId)!
      const proj = ctx.sessionProjections.snapshot(liveSess, [
        'askKnowledgeBindings',
        'askKnowledgeBinding',
        'projectSessionBinding',
        'projectMentions',
      ]).values
      expect(proj.askKnowledgeBindings).toEqual([{ libraryId: libExisting.id, displayName: 'EXISTING_LEGACY_KB_1100' }])
      expect(proj.askKnowledgeBinding).toEqual({ libraryId: libExisting.id, displayName: 'EXISTING_LEGACY_KB_1100' })
      expect(proj.projectSessionBinding).toBeNull()
      expect(proj.projectMentions).toEqual([])
    }

    // 2c. Live JSONL EACCES during lazy-bind on an already-live adopted session.
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      const origMode = (await stat(logPath)).mode & 0o777
      await chmod(logPath, 0o400)
      try {
        await expect(ctx.desktopProjectWorkspace.submitComposer({
          workspaceId: ws.id,
          sessionId: created.sessionId,
          prompt: 'Live EACCES lazy bind @asset:brief.md',
        })).rejects.toThrow(/EACCES/)
      } finally {
        await chmod(logPath, origMode)
      }
      await assertNoRejectedLeakOnDisk()
      const liveSess = ctx.sessions.get(created.sessionId)!
      const proj = ctx.sessionProjections.snapshot(liveSess, [
        'askKnowledgeBindings',
        'askKnowledgeBinding',
        'projectSessionBinding',
        'projectMentions',
      ]).values
      expect(proj.askKnowledgeBindings).toEqual([{ libraryId: libExisting.id, displayName: 'EXISTING_LEGACY_KB_1100' }])
      expect(proj.askKnowledgeBinding).toEqual({ libraryId: libExisting.id, displayName: 'EXISTING_LEGACY_KB_1100' })
      expect(proj.projectSessionBinding).toBeNull()
      expect(proj.projectMentions).toEqual([])
    }

    // 3. Subsequent ordinary prompt sees ZERO leaked KB events, removals,
    // project rules, or mentions in messages, system, or dsh_session_log!
    const beforeOrd = payloads.length
    await ctx.sessionController.prompt({
      sessionId: created.sessionId,
      requestId: brandString<SessionRequestId>('kb-atomic-ord-after-fail'),
      mode: 'queue',
      content: [{ type: 'text', text: 'Ordinary follow-up after rejected KB lazy binds' }],
    }, sig)
    await waitAgentIdle(ctx, created.sessionId)
    expect(payloads).toHaveLength(beforeOrd + 1)
    const ordWire = payloads[beforeOrd] as CapturedDeepSeekPayload
    assertContiguousSessionLog(ordWire)
    const ordWireJson = JSON.stringify(ordWire)
    expect(ordWireJson).not.toContain('REJECTED_BUNDLE_KB_4422')
    expect(ordWireJson).not.toContain('REJECTED_PROJECT_BRIEF_4422')
    expect(ordWireJson).not.toContain('MENTION_BRIEF_MARKER_4422')
    expect(ordWire.dsh_session_log!.events.some(e => e.type === 'ask-knowledge/binding-appended')).toBe(false)
    expect(ordWire.dsh_session_log!.events.some(e => e.type === 'ask-knowledge/binding-removed')).toBe(false)
    expect(ordWire.dsh_session_log!.events.some(e => e.type === 'project/session-bound')).toBe(false)
    expect(ordWire.dsh_session_log!.events.some(e => e.type === 'project/mentions')).toBe(false)

    // 4. Cold restart preserves exact legacy single-library binding and zero project binding.
    await rebootWithProject()
    const resumed = await ctx.sessionController.resolveAgent(created.sessionId)
    expect('error' in resumed).toBe(false)
    if (!('error' in resumed)) {
      const projAfterRestart = ctx.sessionProjections.snapshot(resumed.agent.session, [
        'askKnowledgeBindings',
        'askKnowledgeBinding',
        'projectSessionBinding',
      ]).values
      expect(projAfterRestart.askKnowledgeBindings).toEqual([{ libraryId: libExisting.id, displayName: 'EXISTING_LEGACY_KB_1100' }])
      expect(projAfterRestart.askKnowledgeBinding).toEqual({ libraryId: libExisting.id, displayName: 'EXISTING_LEGACY_KB_1100' })
      expect(projAfterRestart.projectSessionBinding).toBeNull()
    }

    // 5. Fresh submitComposer contention AFTER preflight leaves zero KB binding/removal events or SQLite rows.
    {
      let freshLock: DatabaseSync | undefined
      const offFreshLock = ctx.on('session/flush', (session) => {
        if (session.id !== created.sessionId && freshLock === undefined) {
          freshLock = new DatabaseSync(dbPath)
          freshLock.exec('BEGIN IMMEDIATE')
        }
      })
      try {
        await expect(ctx.desktopProjectWorkspace.submitComposer({
          workspaceId: ws.id,
          prompt: 'Fresh task contention after preflight @asset:brief.md',
        })).rejects.toThrow(/database is locked/)
      } finally {
        offFreshLock()
        if (freshLock !== undefined) {
          freshLock.exec('ROLLBACK')
          freshLock.close()
        }
      }
      const ovAfterFreshFail = await ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
      expect(ovAfterFreshFail.sessions.map(s => s.sessionId).sort()).toEqual([created.sessionId, renamedAdopted.sessionId].sort())
      expect(ovAfterFreshFail.activity.filter(a => a.kind === 'session_created')).toEqual([])
    }

    // 6. Successful retry on the adopted session commits atomically, preserves duplicate-free order
    // `[libExisting, libBundleNew]`, keeps legacy `askKnowledgeBinding` on `libExisting`, and survives restart.
    const beforeRetry = payloads.length
    const retried = await ctx.desktopProjectWorkspace.submitComposer({
      workspaceId: ws.id,
      sessionId: created.sessionId,
      prompt: 'Successful lazy retry @asset:brief.md',
    })
    expect(retried.dispatched).toBe(true)
    await waitAgentIdle(ctx, created.sessionId)
    expect(payloads).toHaveLength(beforeRetry + 1)
    const retryWire = payloads[beforeRetry] as CapturedDeepSeekPayload
    assertContiguousSessionLog(retryWire)
    const retryJson = JSON.stringify(retryWire)
    expect(retryJson).toContain('REJECTED_PROJECT_BRIEF_4422')
    expect(retryJson).toContain('MENTION_BRIEF_MARKER_4422')
    const appendedEvents = retryWire.dsh_session_log!.events.filter(e => e.type === 'ask-knowledge/binding-appended')
    expect(appendedEvents).toHaveLength(2)
    expect(appendedEvents[0]?.data).toEqual({
      library: { libraryId: libBundleNew.id, displayName: 'REJECTED_BUNDLE_KB_4422' },
      bindings: [
        { libraryId: libExisting.id, displayName: 'EXISTING_LEGACY_KB_1100' },
        { libraryId: libBundleNew.id, displayName: 'REJECTED_BUNDLE_KB_4422' },
      ],
    })
    expect(appendedEvents[1]?.data).toEqual({
      library: { libraryId: libBundleSecond.id, displayName: 'REJECTED_BUNDLE_KB_5533' },
      bindings: [
        { libraryId: libExisting.id, displayName: 'EXISTING_LEGACY_KB_1100' },
        { libraryId: libBundleNew.id, displayName: 'REJECTED_BUNDLE_KB_4422' },
        { libraryId: libBundleSecond.id, displayName: 'REJECTED_BUNDLE_KB_5533' },
      ],
    })
    expect(retryWire.dsh_session_log!.events.some(e => e.type === 'ask-knowledge/binding-removed')).toBe(false)

    await rebootWithProject()
    const afterRetryRestart = await ctx.sessionController.resolveAgent(created.sessionId)
    expect('error' in afterRetryRestart).toBe(false)
    if (!('error' in afterRetryRestart)) {
      const projFinal = ctx.sessionProjections.snapshot(afterRetryRestart.agent.session, [
        'askKnowledgeBindings',
        'askKnowledgeBinding',
        'projectSessionBinding',
      ]).values
      expect(projFinal.askKnowledgeBindings).toEqual([
        { libraryId: libExisting.id, displayName: 'EXISTING_LEGACY_KB_1100' },
        { libraryId: libBundleNew.id, displayName: 'REJECTED_BUNDLE_KB_4422' },
        { libraryId: libBundleSecond.id, displayName: 'REJECTED_BUNDLE_KB_5533' },
      ])
      expect(projFinal.askKnowledgeBinding).toEqual({
        libraryId: libExisting.id,
        displayName: 'EXISTING_LEGACY_KB_1100',
      })
      expect(projFinal.projectSessionBinding?.isPrivate).toBe(true)
    }
    const finalOv = await ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
    expect(finalOv.sessions.find(s => s.sessionId === created.sessionId)).toEqual(
      expect.objectContaining({ sessionId: created.sessionId, isPrivate: true, bundleRevision: 1 }),
    )
    expect(finalOv.sharedSessions).toEqual([])

    // 7. Preserve ordered multi-library state and update a renamed existing library's displayName in place
    // without reordering other already-bound libraries.
    await ctx.askKnowledge.renameLibrary({
      libraryId: libExisting.id,
      displayName: 'EXISTING_LEGACY_KB_RENAMED_1100',
    })
    await ctx.desktopProjectWorkspace.submitComposer({
      workspaceId: ws.id,
      sessionId: renamedAdopted.sessionId,
      prompt: 'Bind after library rename',
    })
    await waitAgentIdle(ctx, renamedAdopted.sessionId)
    const renamedProj = ctx.sessionProjections.snapshot(ctx.sessions.get(renamedAdopted.sessionId)!, [
      'askKnowledgeBindings',
      'askKnowledgeBinding',
    ]).values
    expect(renamedProj.askKnowledgeBindings).toEqual([
      { libraryId: libExisting.id, displayName: 'EXISTING_LEGACY_KB_RENAMED_1100' },
      { libraryId: libExtra.id, displayName: 'EXTRA_EXISTING_KB_2200' },
      { libraryId: libBundleNew.id, displayName: 'REJECTED_BUNDLE_KB_4422' },
      { libraryId: libBundleSecond.id, displayName: 'REJECTED_BUNDLE_KB_5533' },
    ])
    expect(renamedProj.askKnowledgeBinding).toEqual({
      libraryId: libExisting.id,
      displayName: 'EXISTING_LEGACY_KB_RENAMED_1100',
    })
  })

  it('releases staged tracking on before-stage SQLite lock and reconciles committed after-append promotions exactly once across adopted, new, and ordinary paths', { timeout: 90_000 }, async () => {
    vi.stubEnv('DEEPSEEK_API_KEY', 'synthetic-loopback-only')
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-deepseek-lock-windows-')))
    tempRoots.push(root)
    const sidecarHome = join(root, 'sidecar')
    await installFakeSidecar(sidecarHome)
    const { baseURL, payloads } = await startSyntheticDeepSeekServer()
    const sig = new AbortController().signal

    // 1. before-stage lock on adopted unbound task after prepareAppend:
    //    fails loudly, leaks nothing to disk or dsh_session_log, and keeps the
    //    unbound private task immediately visible in owner listings without restart.
    {
      const dshHome = join(root, 'before-stage-home')
      const folder = join(root, 'before-stage-ws')
      await mkdir(dshHome, { recursive: true })
      await mkdir(folder, { recursive: true })
      await writeFile(join(folder, 'spec.md'), 'BEFORE_STAGE_SPEC_4422', 'utf8')

      let ctx = await bootOfficialDeepSeekHost({
        dshHome,
        workspaceRoot: folder,
        baseURL,
        compression: 'none',
        mountProjectWorkspace: false,
      })
      const ws = await ctx.workspaceRegistry.create(folder, 'BeforeStageWs')
      const adopted = await ctx.sessionController.create({ workspaceId: ws.id })
      await ctx.sessionController.prompt({
        sessionId: adopted.sessionId,
        requestId: brandString<SessionRequestId>('bs-init-1'),
        mode: 'queue',
        content: [{ type: 'text', text: 'Initial ordinary history' }],
      }, sig)
      await waitAgentIdle(ctx, adopted.sessionId)
      await ctx.fiber.dispose()
      contexts.splice(contexts.indexOf(ctx), 1)

      ctx = await bootOfficialDeepSeekHost({
        dshHome,
        workspaceRoot: folder,
        baseURL,
        compression: 'none',
        mountAskKnowledge: true,
        sidecarHome,
        mountProjectWorkspace: true,
      })
      const lib = await ctx.askKnowledge.createLibrary({ displayName: 'SECRET_BEFORE_STAGE_KB_4422' })
      await ctx.desktopProjectWorkspace.updateBundle({
        workspaceId: ws.id,
        expectedRevision: 0,
        instructions: 'BEFORE_STAGE_RULES_4422',
        knowledgeLibraryIds: [lib.id],
      })

      const dbPath = join(dshHome, 'projects', `${ws.id}.sqlite`)
      const lockDb = new DatabaseSync(dbPath)
      let locked = false
      const origPrepare = ctx.askKnowledge.prepareAppend?.bind(ctx.askKnowledge)
      if (origPrepare === undefined) throw new Error('expected prepareAppend on DesktopAskKnowledge')
      ctx.askKnowledge.prepareAppend = async (...args) => {
        const staged = await origPrepare(...args)
        if (!locked) {
          lockDb.exec('BEGIN IMMEDIATE')
          locked = true
        }
        return staged
      }
      try {
        await expect(ctx.desktopProjectWorkspace.submitComposer({
          workspaceId: ws.id,
          sessionId: adopted.sessionId,
          title: 'REJECTED_BEFORE_STAGE_TITLE_4422',
          prompt: 'Lock right before stageProjectSession @asset:spec.md',
        })).rejects.toThrow(/database is locked/)
      } finally {
        ctx.askKnowledge.prepareAppend = origPrepare
        if (locked) lockDb.exec('ROLLBACK')
        lockDb.close()
      }
      expect(locked).toBe(true)

      const logPath = await findSessionLogFile(join(dshHome, 'sessions'), adopted.sessionId)
      const diskRaw = await readFile(logPath, 'utf8')
      expect(diskRaw).not.toContain('SECRET_BEFORE_STAGE_KB_4422')
      expect(diskRaw).not.toContain('REJECTED_BEFORE_STAGE_TITLE_4422')
      expect(diskRaw).not.toContain('BEFORE_STAGE_RULES_4422')
      expect(diskRaw).not.toContain('BEFORE_STAGE_SPEC_4422')

      // Owner list AND second owner list immediately see the original unbound private task!
      const ownerFirst = (await ctx.projectWorkspaces.listProjectSessions({
        workspaceId: ws.id,
        audience: 'local-owner',
      })).find(row => row.sessionId === adopted.sessionId)
      const ownerSecond = (await ctx.projectWorkspaces.listProjectSessions({
        workspaceId: ws.id,
        audience: 'local-owner',
      })).find(row => row.sessionId === adopted.sessionId)
      expect(ownerFirst).toMatchObject({ sessionId: adopted.sessionId, isPrivate: true, bundleRevision: null })
      expect(ownerSecond).toMatchObject({ sessionId: adopted.sessionId, isPrivate: true, bundleRevision: null })

      // Fresh new task and ordinary sessionController.create failing at before-stage stay hidden and leak nothing.
      const lockDbFresh = new DatabaseSync(dbPath)
      let lockedFresh = false
      ctx.askKnowledge.prepareAppend = async (...args) => {
        const staged = await origPrepare(...args)
        if (!lockedFresh) {
          lockDbFresh.exec('BEGIN IMMEDIATE')
          lockedFresh = true
        }
        return staged
      }
      try {
        await expect(ctx.desktopProjectWorkspace.submitComposer({
          workspaceId: ws.id,
          title: 'HIDDEN_FRESH_DRAFT_4422',
          prompt: 'Fresh submit failing at stageProjectSession',
        })).rejects.toThrow(/database is locked/)
      } finally {
        ctx.askKnowledge.prepareAppend = origPrepare
        if (lockedFresh) lockDbFresh.exec('ROLLBACK')
        lockDbFresh.close()
      }
      expect(lockedFresh).toBe(true)

      const lockDbOrd = new DatabaseSync(dbPath)
      let lockedOrd = false
      ctx.askKnowledge.prepareAppend = async (...args) => {
        const staged = await origPrepare(...args)
        if (!lockedOrd) {
          lockDbOrd.exec('BEGIN IMMEDIATE')
          lockedOrd = true
        }
        return staged
      }
      try {
        await expect(ctx.sessionController.create({ workspaceId: ws.id })).rejects.toThrow(/database is locked/)
      } finally {
        ctx.askKnowledge.prepareAppend = origPrepare
        if (lockedOrd) lockDbOrd.exec('ROLLBACK')
        lockDbOrd.close()
      }
      expect(lockedOrd).toBe(true)

      const listedAfterAllBeforeStage = await ctx.projectWorkspaces.listProjectSessions({
        workspaceId: ws.id,
        audience: 'local-owner',
      })
      expect(listedAfterAllBeforeStage.map(s => s.sessionId)).toEqual([adopted.sessionId])

      const beforeOrd = payloads.length
      await ctx.sessionController.prompt({
        sessionId: adopted.sessionId,
        requestId: brandString<SessionRequestId>('bs-ord-2'),
        mode: 'queue',
        content: [{ type: 'text', text: 'Unrelated ordinary prompt after before-stage lock' }],
      }, sig)
      await waitAgentIdle(ctx, adopted.sessionId)
      expect(JSON.stringify(payloads[beforeOrd]?.dsh_session_log ?? {})).not.toContain('SECRET_BEFORE_STAGE_KB_4422')
      expect(JSON.stringify(payloads[beforeOrd]?.dsh_session_log ?? {})).not.toContain('BEFORE_STAGE_RULES_4422')

      await ctx.fiber.dispose()
      contexts.splice(contexts.indexOf(ctx), 1)
    }

    // 2. after-append lock on adopted, new shared, new private, and ordinary paths:
    //    once appendDurable commits, never present the committed task as rejected or
    //    drop its prompt; finish library finalizers, allow repeated submits while
    //    locked without duplicating bindings, and promote SQLite index exactly once
    //    after locks clear (and across restart).
    {
      const dshHome = join(root, 'after-append-home')
      const folder = join(root, 'after-append-ws')
      await mkdir(dshHome, { recursive: true })
      await mkdir(folder, { recursive: true })
      await writeFile(join(folder, 'brief.md'), 'AFTER_APPEND_BRIEF_8899', 'utf8')

      let ctx = await bootOfficialDeepSeekHost({
        dshHome,
        workspaceRoot: folder,
        baseURL,
        compression: 'none',
        mountProjectWorkspace: false,
      })
      const ws = await ctx.workspaceRegistry.create(folder, 'AfterAppendWs')
      const adopted = await ctx.sessionController.create({ workspaceId: ws.id })
      await ctx.sessionController.prompt({
        sessionId: adopted.sessionId,
        requestId: brandString<SessionRequestId>('aa-init-1'),
        mode: 'queue',
        content: [{ type: 'text', text: 'Adopted history before project mount' }],
      }, sig)
      await waitAgentIdle(ctx, adopted.sessionId)
      await ctx.fiber.dispose()
      contexts.splice(contexts.indexOf(ctx), 1)

      ctx = await bootOfficialDeepSeekHost({
        dshHome,
        workspaceRoot: folder,
        baseURL,
        compression: 'none',
        mountAskKnowledge: true,
        sidecarHome,
        mountProjectWorkspace: true,
      })
      const lib = await ctx.askKnowledge.createLibrary({ displayName: 'COMMITTED_AFTER_APPEND_KB_8899' })
      await ctx.desktopProjectWorkspace.updateBundle({
        workspaceId: ws.id,
        expectedRevision: 0,
        instructions: 'AFTER_APPEND_RULES_8899',
        knowledgeLibraryIds: [lib.id],
      })

      const dbPath = join(dshHome, 'projects', `${ws.id}.sqlite`)
      const runWithAfterAppendLock = async <T>(work: () => Promise<T>): Promise<{
        readonly result: T
        readonly releaseLock: () => void
      }> => {
        const lockDb = new DatabaseSync(dbPath)
        let locked = false
        const origAppend = ctx.sessions.appendDurable.bind(ctx.sessions)
        ctx.sessions.appendDurable = async (...args) => {
          const out = await origAppend(...args)
          if (!locked && args[1].some(e => e.type === 'project/session-bound')) {
            lockDb.exec('BEGIN IMMEDIATE')
            locked = true
          }
          return out
        }
        try {
          const result = await work()
          expect(locked).toBe(true)
          return {
            result,
            releaseLock: () => {
              if (locked) {
                lockDb.exec('ROLLBACK')
                locked = false
              }
              lockDb.close()
            },
          }
        } catch (error: unknown) {
          if (locked) lockDb.exec('ROLLBACK')
          lockDb.close()
          throw error
        } finally {
          ctx.sessions.appendDurable = origAppend
        }
      }

      // 2a. Adopted unbound session with after-append SQLite lock.
      const beforeAdoptedPayloads = payloads.length
      const adoptedRun = await runWithAfterAppendLock(() => ctx.desktopProjectWorkspace.submitComposer({
        workspaceId: ws.id,
        sessionId: adopted.sessionId,
        title: 'Adopted Committed Title',
        prompt: 'Adopt and dispatch despite post-append SQLite lock @asset:brief.md',
      }))
      try {
        expect(adoptedRun.result.dispatched).toBe(true)
        expect(adoptedRun.result.binding.bundleRevision).toBe(1)
        expect(adoptedRun.result.binding.isPrivate).toBe(true)
        await waitAgentIdle(ctx, adopted.sessionId)
        expect(payloads).toHaveLength(beforeAdoptedPayloads + 1)
        expect(JSON.stringify(payloads[beforeAdoptedPayloads]?.dsh_session_log ?? {}))
          .toContain('COMMITTED_AFTER_APPEND_KB_8899')

        // While SQLite is STILL locked, owner view sees the committed binding (private, not shared)
        // and repeated submitComposer on the same session succeeds without duplicating bindings!
        const whileLockedOv = await ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
        expect(whileLockedOv.sessions.find(s => s.sessionId === adopted.sessionId)).toMatchObject({
          title: 'Adopted Committed Title',
          isPrivate: true,
          bundleRevision: 1,
        })
        expect(whileLockedOv.sharedSessions).toEqual([])

        const repeatRes = await ctx.desktopProjectWorkspace.submitComposer({
          workspaceId: ws.id,
          sessionId: adopted.sessionId,
          prompt: 'Repeated follow-up while SQLite promotion is still pending',
        })
        expect(repeatRes.dispatched).toBe(true)
        await waitAgentIdle(ctx, adopted.sessionId)
        const logRaw = await readFile(await findSessionLogFile(join(dshHome, 'sessions'), adopted.sessionId), 'utf8')
        const logEvents = logRaw.trim().split('\n').slice(1).map(l => JSON.parse(l) as { type: string })
        expect(logEvents.filter(e => e.type === 'project/session-bound')).toHaveLength(1)
        expect(logEvents.filter(e => e.type === 'ask-knowledge/binding-appended')).toHaveLength(1)
      } finally {
        adoptedRun.releaseLock()
      }

      // After lock clears, promotion reconciles exactly once!
      const afterUnlockOv = await ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
      expect(afterUnlockOv.sessions.find(s => s.sessionId === adopted.sessionId)).toMatchObject({
        title: 'Adopted Committed Title',
        isPrivate: true,
        bundleRevision: 1,
      })
      expect(afterUnlockOv.activity.filter(a => a.kind === 'session_created' && a.entityId === adopted.sessionId))
        .toHaveLength(1)

      // Next unrelated ordinary prompt sends only delta events (no leaked rejected binding).
      const beforeOrd = payloads.length
      await ctx.sessionController.prompt({
        sessionId: adopted.sessionId,
        requestId: brandString<SessionRequestId>('aa-ord-next'),
        mode: 'queue',
        content: [{ type: 'text', text: 'Unrelated ordinary prompt after recovery' }],
      }, sig)
      await waitAgentIdle(ctx, adopted.sessionId)
      expect(JSON.stringify(payloads[beforeOrd]?.dsh_session_log ?? {}))
        .not.toContain('COMMITTED_AFTER_APPEND_KB_8899')

      // 2b. New shared AND new private tasks with after-append SQLite lock.
      const newSharedRun = await runWithAfterAppendLock(() => ctx.desktopProjectWorkspace.submitComposer({
        workspaceId: ws.id,
        isPrivate: false,
        title: 'New Shared Committed',
        prompt: 'New shared prompt with after-append SQLite lock',
      }))
      const newSharedId = newSharedRun.result.sessionId
      try {
        expect(newSharedRun.result.createdSession).toBe(true)
        expect(newSharedRun.result.dispatched).toBe(true)
        await waitAgentIdle(ctx, newSharedId)
        const lockedSharedOv = await ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
        expect(lockedSharedOv.sharedSessions.find(s => s.sessionId === newSharedId)).toMatchObject({
          title: 'New Shared Committed',
          isPrivate: false,
          bundleRevision: 1,
        })
      } finally {
        newSharedRun.releaseLock()
      }

      const newPrivateRun = await runWithAfterAppendLock(() => ctx.desktopProjectWorkspace.submitComposer({
        workspaceId: ws.id,
        isPrivate: true,
        title: 'New Private Committed',
        prompt: 'New private prompt with after-append SQLite lock',
      }))
      const newPrivateId = newPrivateRun.result.sessionId
      try {
        expect(newPrivateRun.result.createdSession).toBe(true)
        expect(newPrivateRun.result.dispatched).toBe(true)
        await waitAgentIdle(ctx, newPrivateId)
        const lockedPrivOv = await ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
        expect(lockedPrivOv.sessions.find(s => s.sessionId === newPrivateId)).toMatchObject({
          title: 'New Private Committed',
          isPrivate: true,
          bundleRevision: 1,
        })
        expect(lockedPrivOv.sharedSessions.some(s => s.sessionId === newPrivateId)).toBe(false)
      } finally {
        newPrivateRun.releaseLock()
      }

      // 2c. Ordinary sessionController.create with after-append SQLite lock stays alive and reconciles on restart!
      const ordRun = await runWithAfterAppendLock(() => ctx.sessionController.create({ workspaceId: ws.id }))
      const ordinaryId = ordRun.result.sessionId
      try {
        expect(ctx.agents.get(ordinaryId)).toBeDefined()
        expect(ctx.workspaceRegistry.get(ws.id)?.sessionIds).toContain(ordinaryId)
      } finally {
        ordRun.releaseLock()
      }

      // Reboot WITHOUT calling overview first to prove restart reconciles ordinaryId too!
      await ctx.fiber.dispose()
      contexts.splice(contexts.indexOf(ctx), 1)
      ctx = await bootOfficialDeepSeekHost({
        dshHome,
        workspaceRoot: folder,
        baseURL,
        compression: 'none',
        mountAskKnowledge: true,
        sidecarHome,
        mountProjectWorkspace: true,
      })

      const finalOv = await ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
      const finalOvRetry = await ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
      const expectedIds = [adopted.sessionId, newSharedId, newPrivateId, ordinaryId].sort()
      expect(finalOv.sessions.map(s => s.sessionId).sort()).toEqual(expectedIds)
      expect(finalOvRetry.sessions.map(s => s.sessionId).sort()).toEqual(expectedIds)
      expect(finalOv.sharedSessions.map(s => s.sessionId)).toEqual([newSharedId])
      for (const sid of expectedIds) {
        expect(finalOv.activity.filter(a => a.kind === 'session_created' && a.entityId === sid)).toHaveLength(1)
        expect(finalOvRetry.activity.filter(a => a.kind === 'session_created' && a.entityId === sid)).toHaveLength(1)
      }
      expect(finalOv.sharedActivity.filter(a => a.kind === 'session_created').map(a => a.entityId)).toEqual([newSharedId])

      const verifyDb = new DatabaseSync(dbPath, { readOnly: true })
      try {
        expect((verifyDb.prepare('SELECT COUNT(*) AS n FROM staged_project_sessions').get() as { n: number }).n).toBe(0)
        expect((verifyDb.prepare('SELECT session_id FROM project_sessions').all() as Array<{ session_id: string }>).map(r => r.session_id).sort())
          .toEqual(expectedIds)
      } finally {
        verifyDb.close()
      }
    }
  })

  it('keeps askKnowledgeBinding aligned with askKnowledgeBindings[0] live, on disk, and after restart when Ask Knowledge detaches or replaces concurrently with first-use adoption', async () => {
    const { baseURL } = await startSyntheticDeepSeekServer()
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-ds-concurrent-kb-')))
    tempRoots.push(root)
    const dshHome = join(root, 'concurrent-kb-home')
    const folder = join(root, 'concurrent-kb-ws')
    const sidecarHome = join(root, 'concurrent-kb-sidecar')
    await mkdir(dshHome, { recursive: true })
    await mkdir(folder, { recursive: true })
    await mkdir(sidecarHome, { recursive: true })
    await installFakeSidecar(sidecarHome)
    const sig = new AbortController().signal

    // Case A: concurrent detach of old library during first-use adoption.
    // Case B: concurrent replace with a new user library during first-use adoption.
    let ctx = await bootOfficialDeepSeekHost({
      dshHome,
      workspaceRoot: folder,
      baseURL,
      compression: 'none',
      mountAskKnowledge: true,
      sidecarHome,
      mountProjectWorkspace: false,
    })
    const ws = await ctx.workspaceRegistry.create(folder, 'ConcurrentKbFirstUseWs')
    const libOld = await ctx.askKnowledge.createLibrary({ displayName: 'OLD_DETACHED_LIB' })
    const libUser = await ctx.askKnowledge.createLibrary({ displayName: 'USER_REPLACEMENT_LIB' })
    const libProj = await ctx.askKnowledge.createLibrary({ displayName: 'PROJECT_APPENDED_LIB' })

    const sDetach = await ctx.sessionController.create({ workspaceId: ws.id })
    await ctx.sessionController.attachAskKnowledge({ sessionId: sDetach.sessionId, libraryId: libOld.id }, sig)
    await ctx.sessionController.prompt({
      sessionId: sDetach.sessionId,
      requestId: brandString<SessionRequestId>('kb-race-detach-t1'),
      content: [{ type: 'text', text: 'Initial unbound turn A' }],
      mode: 'queue',
    }, sig)
    await waitAgentIdle(ctx, sDetach.sessionId)

    const sReplace = await ctx.sessionController.create({ workspaceId: ws.id })
    await ctx.sessionController.attachAskKnowledge({ sessionId: sReplace.sessionId, libraryId: libOld.id }, sig)
    await ctx.sessionController.prompt({
      sessionId: sReplace.sessionId,
      requestId: brandString<SessionRequestId>('kb-race-replace-t1'),
      content: [{ type: 'text', text: 'Initial unbound turn B' }],
      mode: 'queue',
    }, sig)
    await waitAgentIdle(ctx, sReplace.sessionId)

    await ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(ctx), 1)

    ctx = await bootOfficialDeepSeekHost({
      dshHome,
      workspaceRoot: folder,
      baseURL,
      compression: 'none',
      mountAskKnowledge: true,
      sidecarHome,
      mountProjectWorkspace: true,
    })
    await ctx.desktopProjectWorkspace.updateBundle({
      workspaceId: ws.id,
      expectedRevision: 0,
      knowledgeLibraryIds: [libProj.id],
    })
    await ctx.sessionController.resolveAgent(sDetach.sessionId)
    await ctx.sessionController.resolveAgent(sReplace.sessionId)

    // Interleave concurrent detach (during flush before lock) and concurrent replace
    // (arriving on an independent async turn while appendDurable holds withSessionLock!).
    let detachTriggered = false
    let replaceTriggered = false
    let detachFlushCount = 0
    let replaceFlushCount = 0
    const concurrentOps: Promise<unknown>[] = []
    const offFlush = ctx.on('session/flush', async (s) => {
      if (s.id === sDetach.sessionId) {
        detachFlushCount += 1
        if (detachFlushCount === 2 && !detachTriggered) {
          detachTriggered = true
          // Detach arrives concurrently right during the pre-stage flush barrier.
          const op = ctx.askKnowledge.detach({ sessionId: sDetach.sessionId, libraryId: libOld.id })
          concurrentOps.push(op)
          await op
        }
      } else if (s.id === sReplace.sessionId) {
        replaceFlushCount += 1
        if (replaceFlushCount === 2 && !replaceTriggered) {
          replaceTriggered = true
          const op = new Promise<void>((resolve, reject) => {
            setTimeout(() => {
              ctx.askKnowledge.attach({
                sessionId: sReplace.sessionId,
                libraryId: libUser.id,
                mode: 'replace',
              }).then(() => { resolve() }, reject)
            }, 0)
          })
          concurrentOps.push(op)
        }
      }
    })

    try {
      await ctx.desktopProjectWorkspace.submitComposer({
        workspaceId: ws.id,
        sessionId: sDetach.sessionId,
        prompt: 'First use concurrent detach',
      })
      await Promise.all(concurrentOps)
      await waitAgentIdle(ctx, sDetach.sessionId)

      await ctx.desktopProjectWorkspace.submitComposer({
        workspaceId: ws.id,
        sessionId: sReplace.sessionId,
        prompt: 'First use concurrent replace',
      })
      await Promise.all(concurrentOps)
      await waitAgentIdle(ctx, sReplace.sessionId)
    } finally {
      offFlush()
    }
    expect(detachTriggered).toBe(true)
    expect(replaceTriggered).toBe(true)

    const liveDetachProj = ctx.sessionProjections.snapshot(
      ctx.sessions.get(sDetach.sessionId)!,
      ['askKnowledgeBindings', 'askKnowledgeBinding'],
    ).values
    expect(liveDetachProj.askKnowledgeBindings?.map(b => b.displayName)).toEqual(['PROJECT_APPENDED_LIB'])
    expect(liveDetachProj.askKnowledgeBinding?.displayName).toBe('PROJECT_APPENDED_LIB')

    const liveReplaceProj = ctx.sessionProjections.snapshot(
      ctx.sessions.get(sReplace.sessionId)!,
      ['askKnowledgeBindings', 'askKnowledgeBinding'],
    ).values
    expect(liveReplaceProj.askKnowledgeBinding?.displayName).toBe(
      liveReplaceProj.askKnowledgeBindings?.[0]?.displayName,
    )
    expect(liveReplaceProj.askKnowledgeBindings?.map(b => b.displayName)).toContain('USER_REPLACEMENT_LIB')

    // Verify on-disk event payload `data.bindings` for detach is authoritative (no stale OLD_DETACHED_LIB).
    const detachDisk = (await ctx.sessionController.inspect(sDetach.sessionId)).events
      .filter((e): e is Extract<typeof e, { type: 'ask-knowledge/binding-appended' }> =>
        e.type === 'ask-knowledge/binding-appended',
      )
    expect(detachDisk).toHaveLength(1)
    expect(detachDisk[0]?.data.bindings.map(b => b.displayName)).toEqual(['PROJECT_APPENDED_LIB'])

    await ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(ctx), 1)

    // Cold restart must agree with live projections on both sessions.
    ctx = await bootOfficialDeepSeekHost({
      dshHome,
      workspaceRoot: folder,
      baseURL,
      compression: 'none',
      mountAskKnowledge: true,
      sidecarHome,
      mountProjectWorkspace: true,
    })
    const resumedDetach = await ctx.sessionController.resolveAgent(sDetach.sessionId)
    expect('error' in resumedDetach).toBe(false)
    if (!('error' in resumedDetach)) {
      const coldDetachProj = ctx.sessionProjections.snapshot(
        resumedDetach.agent.session,
        ['askKnowledgeBindings', 'askKnowledgeBinding'],
      ).values
      expect(coldDetachProj.askKnowledgeBindings?.map(b => b.displayName)).toEqual(['PROJECT_APPENDED_LIB'])
      expect(coldDetachProj.askKnowledgeBinding?.displayName).toBe('PROJECT_APPENDED_LIB')
    }

    const resumedReplace = await ctx.sessionController.resolveAgent(sReplace.sessionId)
    expect('error' in resumedReplace).toBe(false)
    if (!('error' in resumedReplace)) {
      const coldReplaceProj = ctx.sessionProjections.snapshot(
        resumedReplace.agent.session,
        ['askKnowledgeBindings', 'askKnowledgeBinding'],
      ).values
      expect(coldReplaceProj.askKnowledgeBindings).toEqual(liveReplaceProj.askKnowledgeBindings)
      expect(coldReplaceProj.askKnowledgeBinding).toEqual(liveReplaceProj.askKnowledgeBinding)
      expect(coldReplaceProj.askKnowledgeBinding?.displayName).toBe(
        coldReplaceProj.askKnowledgeBindings?.[0]?.displayName,
      )
    }
  })
})
