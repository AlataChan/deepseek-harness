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
})
