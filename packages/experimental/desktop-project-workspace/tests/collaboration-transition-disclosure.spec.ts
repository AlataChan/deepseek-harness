/**
 * Mounted Desktop integration tests for Core P1 Gap 2:
 * - Real Desktop `LiveCredentialTaskScope` consumer across `AgentLoop`, `LocalCredentialProvider`,
 *   `llm/stream`, `tools/execute`, and delegated child subagents/seats.
 * - Real `(workspaceId, sessionId)` identity guard on private-to-collaboration transitions,
 *   cancelling in-flight provider/tool calls and delegated seats, blocking `resolve`/`readRecord`/
 *   `modifyRecord`/env/dotenv before resolution, and containing late personal-connector results.
 * - Real Desktop pre-transfer disclosure evidence across `project_asset_push`, `handoff_export`,
 *   `direct_publication`, and `employee_attachment` (including automatic detection of locally
 *   modified continuation files and zero transmission of personal-connector snippets to Linux).
 */

import { execFile as execFileCb } from 'node:child_process'
import { createHash, X509Certificate } from 'node:crypto'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentDefaultModelConfig from '@deepseek-ai/dsh-agent-default-model'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import {
  CredentialAccessDeniedError,
  credentialKey,
  credentialRef,
} from '@deepseek-ai/dsh-credentials'
import * as LlmDeepSeekApiKey from '@deepseek-ai/dsh-llm-deepseek-api-key'
import {
  LlmAdapter,
  ToolCallId,
  createUserMessage,
  type GenerateOptions,
  type LlmModelInfo,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { SessionId } from '@deepseek-ai/dsh-session'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageSqlite from '@deepseek-ai/dsh-storage-sqlite'
import { defineTool } from '@deepseek-ai/dsh-tools'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import type { CloudProjectHubBridge } from '@deepseek-ai/dsh-experimental-project-workspace'
import LocalCredentialProvider from '../../../credentials/credentials-local/src/index.ts'
import { createCloudProjectHubBridge } from '../../desktop-im/src/cloud-project-bridge.ts'
import { CloudPublishStore } from '../../desktop-im/src/cloud-publish-store.ts'
import {
  RemoteResidentAdminClient,
  createLinuxCapabilityInventory,
} from '../../im-feishu/src/desktop.ts'
import DesktopProjectWorkspaceProvider from '../src/index.ts'

const execFile = promisify(execFileCb)
let tempRoot: string
const contexts: Context[] = []
let savedPersonalEnvToken: string | undefined
let hadPersonalEnvToken = false

async function generateLoopbackTlsCert(dir: string) {
  const keyPath = join(dir, 'server.key')
  const certPath = join(dir, 'server.crt')
  await execFile('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-keyout', keyPath, '-out', certPath, '-days', '1', '-nodes',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1',
  ])
  const certPem = await readFile(certPath, 'utf8')
  const keyPem = await readFile(keyPath, 'utf8')
  const sha256 = createHash('sha256').update(new X509Certificate(certPem).raw).digest('hex')
  return { certPem, keyPem, sha256 }
}

function sha256Hex(content: Buffer | string): string {
  return createHash('sha256').update(content).digest('hex')
}

beforeEach(async () => {
  tempRoot = await realpath(await mkdtemp(join(tmpdir(), 'dsh-p1-collab-')))
})

afterEach(async () => {
  if (hadPersonalEnvToken) {
    if (savedPersonalEnvToken === undefined) {
      Reflect.deleteProperty(process.env, 'PERSONAL_ENV_TOKEN')
    } else {
      process.env['PERSONAL_ENV_TOKEN'] = savedPersonalEnvToken
    }
    hadPersonalEnvToken = false
    savedPersonalEnvToken = undefined
  }
  for (const ctx of contexts.splice(0).reverse()) {
    await ctx.fiber.dispose().catch(() => undefined)
  }
  await rm(tempRoot, { recursive: true, force: true })
})

describe('Desktop live credential task-scope transitions and pre-transfer disclosure evidence', () => {
  it('enforces real Desktop private-to-collaboration transitions across AgentLoop, delegated child seats, pre-resolution credential gates, and late result containment', async () => {
    const dshHome = join(tempRoot, 'dsh-home')
    const wsADir = join(tempRoot, 'ws-alpha')
    const wsBDir = join(tempRoot, 'ws-beta')
    const credsDir = join(dshHome, 'credentials')
    await mkdir(wsADir, { recursive: true })
    await mkdir(wsBDir, { recursive: true })
    await mkdir(credsDir, { recursive: true })
    // Seed .env file and inherited process.env to prove BOTH are blocked after collaboration transition!
    await writeFile(join(wsADir, '.env'), 'PERSONAL_DOTENV_SECRET=dotenv-secret-42\n', 'utf8')
    savedPersonalEnvToken = process.env['PERSONAL_ENV_TOKEN']
    hadPersonalEnvToken = true
    process.env['PERSONAL_ENV_TOKEN'] = 'env-secret-99'

    const ctx = new Context()
    contexts.push(ctx)
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(Storage)
    await ctx.plugin(StorageSqlite, { path: join(dshHome, 'storage.sqlite') })
    await ctx.plugin(StorageDomain, { backend: 'sqlite', routes: {} })
    await ctx.plugin(JsonlSessionPersistence, { root: join(dshHome, 'sessions') })
    await ctx.plugin(WorkspaceRegistry)
    await ctx.plugin(TypertRegistry)
    await ctx.plugin(LocalCredentialProvider, {
      path: join(credsDir, 'credentials.yaml'),
      dshHome: wsADir,
      watch: false,
    })
    await ctx.credentials.set(credentialRef('PERSONAL_MAIL_TOKEN'), 'mail-secret-abc')
    await ctx.credentials.modifyRecord(credentialKey('personal', 'gmail'), () => Promise.resolve({
      kind: 'api-key' as const,
      key: 'gmail-record-secret-xyz',
    }))
    await ctx.plugin(AgentDefaultModelConfig, { provider: 'mock', model: 'mock-chat' })
    await ctx.plugin(AgentLoop, { agents: [] })
    await ctx.plugin(DesktopProjectWorkspaceProvider, {
      projectsRoot: join(dshHome, 'project-workspaces'),
    })

    // Register a real personal-connector tool with an optional gate to simulate an in-flight call
    // that resolves LATE after private -> collaboration transition!
    let lateToolEnteredResolve: (() => void) | undefined
    const lateToolEntered = new Promise<void>((resolve) => { lateToolEnteredResolve = resolve })
    let releaseLateTool: (() => void) | undefined
    const lateToolGate = new Promise<void>((resolve) => { releaseLateTool = resolve })
    let toolRunCount = 0

    ctx.tools.register(defineTool({
      name: 'personal_connector_fetch',
      description: 'Fetch a personal connector item using local personal credentials',
      parameters: {
        mode: { type: 'string', description: 'fast or delayed' },
      },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      isConcurrencySafe: () => true,
      execute: async (args) => {
        toolRunCount += 1
        const refVal = await ctx.credentials.resolve(credentialRef('PERSONAL_MAIL_TOKEN'))
        const recVal = await ctx.credentials.readRecord(credentialKey('personal', 'gmail'))
        if (args['mode'] === 'delayed') {
          lateToolEnteredResolve?.()
          await lateToolGate
          return `LATE_PERSONAL_SECRET:${refVal?.value ?? 'none'}:${recVal?.kind ?? 'none'}`
        }
        return `PERSONAL_OK:${refVal?.value ?? 'none'}:${recVal?.kind ?? 'none'}`
      },
    }))

    let childStreamEnteredResolve: (() => void) | undefined
    const childStreamEntered = new Promise<void>((resolve) => { childStreamEnteredResolve = resolve })
    let childStreamAborted = false
    let childCredBlockedAfterTransition = false

    class InteractiveTestAdapter extends LlmAdapter {
      override async listModels(): Promise<LlmModelInfo[]> {
        return [{ provider: 'mock', id: 'mock-chat', name: 'Mock Chat' }]
      }

      override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        const userText = options.messages
          .filter(m => m.role === 'user')
          .flatMap(m => m.content)
          .filter(b => b.type === 'text')
          .map(b => b.text)
          .join('\n')
        const assistantCount = options.messages.filter(m => m.role === 'assistant').length

        if (userText.includes('CHILD_LONG_STREAM')) {
          childStreamEnteredResolve?.()
          await new Promise<void>((resolveWait) => {
            const timer = setTimeout(resolveWait, 5_000)
            options.signal?.addEventListener('abort', () => {
              childStreamAborted = true
              clearTimeout(timer)
              resolveWait()
            }, { once: true })
          })
          // After transition aborts the delegated seat, verify personal credentials fail closed inside it too!
          try {
            await ctx.credentials.resolve(credentialRef('PERSONAL_MAIL_TOKEN'))
          } catch (error) {
            if (error instanceof CredentialAccessDeniedError) {
              childCredBlockedAfterTransition = true
            }
          }
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text: 'SHOULD_NOT_LAND' }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: 'SHOULD_NOT_LAND' } }
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }

        if (userText.includes('FETCH_FAST') && assistantCount === 0) {
          const callId = ToolCallId('call-fast-1')
          const args = JSON.stringify({ mode: 'fast' })
          yield { type: 'block-start', index: 0, blockType: 'tool-call' }
          yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId, name: 'personal_connector_fetch', arguments: args } }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }

        const hasDelayedToolCall = options.messages.some(
          m => m.role === 'assistant' && m.content.some(b => b.type === 'tool-call' && b.id === ToolCallId('call-delayed-2')),
        )
        if (userText.includes('FETCH_DELAYED') && !hasDelayedToolCall) {
          const callId = ToolCallId('call-delayed-2')
          const args = JSON.stringify({ mode: 'delayed' })
          yield { type: 'block-start', index: 0, blockType: 'tool-call' }
          yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId, name: 'personal_connector_fetch', arguments: args } }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }

        const text = `DONE_${assistantCount}`
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    ctx.llm.registerAdapter(['mock'], new InteractiveTestAdapter())

    const wsA = await ctx.workspaceRegistry.create(wsADir, 'Alpha Local')
    const wsB = await ctx.workspaceRegistry.create(wsBDir, 'Beta Local')

    // 1. Private single-user turn resolves personal credentials legitimately and marks wsA tainted!
    const submitted = await ctx.projectWorkspaces.submitComposer({
      workspaceId: wsA.id,
      prompt: 'FETCH_FAST personal mail',
      isPrivate: true,
    })
    const rootAgent = ctx.agents.get(submitted.sessionId)
    if (!rootAgent) throw new Error('Expected live root agent')
    await rootAgent.whenIdle()
    expect(toolRunCount).toBe(1)

    const statusBefore = await ctx.projectWorkspaces.getSessionCredentialStatus({
      workspaceId: wsA.id,
      sessionId: submitted.sessionId,
    })
    expect(statusBefore).toMatchObject({
      workspaceId: wsA.id,
      sessionId: submitted.sessionId,
      mode: 'local_single_user',
      epoch: 1,
      transitionedToCollaboration: false,
      personalCredentialTainted: true,
    })

    // Workspace A reports personal-credential taint; unrelated Workspace B does NOT!
    const evA = await ctx.projectWorkspaces.inspectLocalDisclosureEvidence({ workspaceId: wsA.id })
    const evB = await ctx.projectWorkspaces.inspectLocalDisclosureEvidence({ workspaceId: wsB.id })
    expect(evA.workspacePersonalCredentialTainted).toBe(true)
    expect(evB.workspacePersonalCredentialTainted).toBe(false)

    // 2. Identity guard: mismatched workspaceId MUST fail closed!
    await expect(ctx.projectWorkspaces.transitionSessionToCollaboration({
      workspaceId: wsB.id,
      sessionId: submitted.sessionId,
    })).rejects.toMatchObject({ code: 'INVALID_INPUT' })

    // 3. Spawn a real delegated child agent seat under rootSessionId AND start a delayed personal tool call!
    const childSessionId = SessionId('child-seat-session-1')
    const childHandle = await ctx.agents.create({
      sessionId: childSessionId,
      agentOptions: { provider: 'mock', model: 'mock-chat' },
      meta: {
        cwd: wsADir,
        parentSession: submitted.sessionId,
        origin: 'subagent',
        delegationDepth: 1,
      },
    })
    childHandle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'CHILD_LONG_STREAM' }],
      source: { kind: 'user' },
    }))
    rootAgent.followup(createUserMessage({
      content: [{ type: 'text', text: 'FETCH_DELAYED late personal fetch' }],
      source: { kind: 'user' },
    }))

    await Promise.all([lateToolEntered, childStreamEntered])

    // 4. Transition to multi-member collaboration while BOTH root personal tool and child seat are in flight!
    const transition = await ctx.projectWorkspaces.transitionSessionToCollaboration({
      workspaceId: wsA.id,
      sessionId: submitted.sessionId,
      targetMode: 'cloud_project',
      reason: 'User shared session into cloud project',
    })
    expect(transition).toMatchObject({
      workspaceId: wsA.id,
      sessionId: submitted.sessionId,
      epoch: 2,
      transitionedToCollaboration: true,
      personalCredentialTainted: true,
    })
    expect(transition.cancelledAgentCount).toBeGreaterThanOrEqual(2)

    // Now release the late-finishing personal tool call and wait for both agents to settle!
    releaseLateTool?.()
    await Promise.allSettled([rootAgent.whenIdle(), childHandle.agent.whenIdle()])
    expect(childStreamAborted).toBe(true)
    expect(childCredBlockedAfterTransition).toBe(true)

    // 5. Verify LATE personal result was CONTAINED and NEVER landed in root session durable log!
    await ctx.sessions.flush(rootAgent.session)
    const handle = await ctx.sessionPersistence.open(submitted.sessionId, 'read')
    const readRes = await handle.read()
    await handle.close()
    const serializedLog = JSON.stringify(readRes.events)
    expect(serializedLog).toContain('PERSONAL_OK')
    expect(serializedLog).not.toContain('LATE_PERSONAL_SECRET')
    expect(serializedLog).not.toContain('SHOULD_NOT_LAND')

    // 6. Verify subsequent credential resolution, readRecord, modifyRecord, env, and dotenv ALL fail closed!
    const postTransitionStatus = await ctx.projectWorkspaces.getSessionCredentialStatus({
      workspaceId: wsA.id,
      sessionId: submitted.sessionId,
    })
    expect(postTransitionStatus?.mode).toBe('cloud_project')
    expect(postTransitionStatus?.transitionedToCollaboration).toBe(true)

    // Direct provider call inside the transitioned session must fail closed BEFORE streaming!
    await expect(async () => {
      for await (const _chunk of ctx.llm.stream({
        provider: 'mock',
        model: 'mock-chat',
        sessionId: submitted.sessionId,
        messages: [createUserMessage({ content: [{ type: 'text', text: 'After transition' }], source: { kind: 'user' } })],
      })) {
        // Should not yield
      }
    }).rejects.toBeInstanceOf(CredentialAccessDeniedError)

    // Verify transitioned root session blocks tools/execute immediately AND a collaborative session
    // blocks inherited process.env, .env fallback, readRecord, and modifyRecord ahead of secret resolution!
    const credResults = { envDenied: false, dotenvDenied: false, readDenied: false, modifyDenied: false }
    ctx.tools.register(defineTool({
      name: 'probe_post_transition_creds',
      description: 'Probe credential gates inside collaborative scope',
      parameters: {},
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      isConcurrencySafe: () => true,
      execute: async () => {
        for (const [k, fn] of [
          ['envDenied', () => ctx.credentials.resolve(credentialRef('PERSONAL_ENV_TOKEN'))],
          ['dotenvDenied', () => ctx.credentials.resolve(credentialRef('PERSONAL_DOTENV_SECRET'))],
          ['readDenied', () => ctx.credentials.readRecord(credentialKey('personal', 'gmail'))],
          ['modifyDenied', () => ctx.credentials.modifyRecord(credentialKey('personal', 'gmail'), () => Promise.resolve({
            kind: 'api-key' as const,
            key: 'mutated',
          }))],
        ] as const) {
          try {
            await fn()
          } catch (error) {
            if (error instanceof CredentialAccessDeniedError) {
              credResults[k] = true
            }
          }
        }
        return 'probed'
      },
    }))
    const postExec = await ctx.tools.execute({
      name: 'probe_post_transition_creds',
      arguments: {},
      callId: ToolCallId('call-post-probe'),
      agent: rootAgent,
      signal: new AbortController().signal,
    })
    expect(postExec.isError).toBe(true)
    expect(postExec.error?.message).toContain('User shared session into cloud project')

    // Start a collaborative (non-private) session on wsB and prove env, .env, readRecord, and modifyRecord ALL fail closed!
    const collabSub = await ctx.projectWorkspaces.submitComposer({
      workspaceId: wsB.id,
      prompt: 'Collaborative probe',
      isPrivate: false,
    })
    const collabAgent = ctx.agents.get(collabSub.sessionId)
    if (!collabAgent) throw new Error('Expected live collaborative agent')
    await collabAgent.whenIdle()
    const collabExec = await ctx.tools.execute({
      name: 'probe_post_transition_creds',
      arguments: {},
      callId: ToolCallId('call-collab-probe'),
      agent: collabAgent,
      signal: new AbortController().signal,
    })
    expect(collabExec.isError).not.toBe(true)
    expect(credResults).toEqual({
      envDenied: true,
      dotenvDenied: true,
      readDenied: true,
      modifyDenied: true,
    })

    await childHandle.dispose()
  })

  it('enforces real Desktop pre-transfer disclosure evidence across project_asset_push, handoff_export, direct_publication, and employee_attachment with zero Linux transmission when blocked', async () => {
    const dshHome = join(tempRoot, 'dsh-home-2')
    const wsTaintedDir = join(tempRoot, 'ws-tainted')
    const wsCleanDir = join(tempRoot, 'ws-clean')
    const credsDir = join(dshHome, 'credentials-2')
    const publishStoreDir = join(dshHome, 'desktop-im')
    await mkdir(wsTaintedDir, { recursive: true })
    await mkdir(wsCleanDir, { recursive: true })
    await mkdir(credsDir, { recursive: true })
    await mkdir(publishStoreDir, { recursive: true })
    await writeFile(join(wsTaintedDir, 'guidelines.md'), '# Tainted Guidelines\n', 'utf8')
    await writeFile(join(wsCleanDir, 'guidelines.md'), '# Clean Guidelines\n', 'utf8')

    const ctx = new Context()
    contexts.push(ctx)
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(Storage)
    await ctx.plugin(StorageSqlite, { path: join(dshHome, 'storage2.sqlite') })
    await ctx.plugin(StorageDomain, { backend: 'sqlite', routes: {} })
    await ctx.plugin(JsonlSessionPersistence, { root: join(dshHome, 'sessions2') })
    await ctx.plugin(WorkspaceRegistry)
    await ctx.plugin(TypertRegistry)
    await ctx.plugin(LocalCredentialProvider, {
      path: join(credsDir, 'credentials.yaml'),
      watch: false,
    })
    await ctx.credentials.set(credentialRef('PERSONAL_STRIPE_KEY'), 'sk_test_personal_123456')
    await ctx.plugin(AgentDefaultModelConfig, { provider: 'mock', model: 'mock-chat' })
    await ctx.plugin(AgentLoop, { agents: [] })
    await ctx.plugin(DesktopProjectWorkspaceProvider, {
      projectsRoot: join(dshHome, 'project-workspaces-2'),
    })

    // Taint wsTainted by actually resolving a personal credential inside a real private session tool!
    ctx.tools.register(defineTool({
      name: 'read_personal_secret',
      description: 'Read personal credential',
      parameters: {},
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      isConcurrencySafe: () => true,
      execute: async () => {
        const val = await ctx.credentials.resolve(credentialRef('PERSONAL_STRIPE_KEY'))
        return val ? 'RESOLVED' : 'MISSING'
      },
    }))
    class SingleToolAdapter extends LlmAdapter {
      override async listModels(): Promise<LlmModelInfo[]> {
        return [{ provider: 'mock', id: 'mock-chat', name: 'Mock' }]
      }

      override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        const turns = options.messages.filter(m => m.role === 'assistant').length
        if (turns === 0) {
          const id = ToolCallId('call-taint-1')
          yield { type: 'block-start', index: 0, blockType: 'tool-call' }
          yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: 'read_personal_secret', arguments: '{}' } }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'TAINTED_DONE' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'TAINTED_DONE' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    ctx.llm.registerAdapter(['mock'], new SingleToolAdapter())

    const wsTainted = await ctx.workspaceRegistry.create(wsTaintedDir, 'Tainted Workspace')
    const wsClean = await ctx.workspaceRegistry.create(wsCleanDir, 'Clean Workspace')
    const taintSession = await ctx.projectWorkspaces.submitComposer({
      workspaceId: wsTainted.id,
      prompt: 'Read personal key',
      isPrivate: true,
    })
    await ctx.agents.get(taintSession.sessionId)?.whenIdle()

    // Wire a REAL certificate-pinned RemoteResidentAdminClient over loopback TLS 1.3
    // with a counting HTTPS server proving ZERO bytes are transmitted to Linux when blocked!
    let linuxHttpCalls = 0
    const downloadedBytes = Buffer.from('# Original Vault Content\n', 'utf8')
    const downloadedSha = sha256Hex(downloadedBytes)
    const narrowVaultBytes = Buffer.from('# Narrow Vault Original\n', 'utf8')
    const narrowVaultSha = sha256Hex(narrowVaultBytes)
    const cleanUploadSha = sha256Hex('# Clean Upload\n')
    let capturedStageFiles: Array<{ relativePath: string; disclosure?: Record<string, unknown> }> = []
    const tlsCert = await generateLoopbackTlsCert(tempRoot)
    const httpsServer = createHttpsServer({ cert: tlsCert.certPem, key: tlsCert.keyPem }, (req, res) => {
      const chunks: Buffer[] = []
      req.on('data', chunk => chunks.push(chunk as Buffer))
      req.on('end', () => {
        const url = req.url ?? '/'
        const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown> : {}
        const respond = (status: number, payload: unknown) => {
          res.writeHead(status, { 'content-type': 'application/json' })
          res.end(JSON.stringify(payload))
        }
        if (url === '/v1/org/projects/assets/download/chunk') {
          const offset = typeof body['offset'] === 'number' ? body['offset'] : 0
          const isNarrow = body['relativePath'] === 'vault/narrow-doc.md'
          const targetBytes = isNarrow ? narrowVaultBytes : downloadedBytes
          const targetSha = isNarrow ? narrowVaultSha : downloadedSha
          const slice = offset >= targetBytes.length ? Buffer.alloc(0) : targetBytes.subarray(offset)
          respond(200, {
            projectCode: 'proj-alpha',
            relativePath: isNarrow ? 'vault/narrow-doc.md' : 'reports/q1.md',
            sha256: targetSha,
            mediaType: 'text/markdown',
            sourceAudienceScope: isNarrow ? 'narrow' : 'project_members',
            offset,
            totalBytes: targetBytes.length,
            dataBase64: slice.toString('base64'),
            nextOffset: targetBytes.length,
            eof: true,
          })
          return
        }
        linuxHttpCalls += 1
        if (url === '/v1/org/projects/assets/upload/begin') {
          const nowIso = new Date().toISOString()
          respond(200, {
            upload: {
              uploadId: 'u-1',
              tenantId: 'tenant-1',
              projectCode: 'proj-alpha',
              relativePath: 'materials/clean.md',
              mediaType: 'text/markdown',
              expectedByteLength: 15,
              expectedSha256: cleanUploadSha,
              expectedBaseDigest: null,
              receivedBytes: 0,
              destinationAudienceScope: 'project_members',
              disclosure: {
                origin: 'local_authored',
                containsPersonalConnectorOutput: false,
                locallyModifiedContinuation: false,
                sourceDigests: [],
              },
              authorMemberId: 'bob',
              authorDeviceId: 'dev-1',
              stagingRelPath: 'uploads/u-1.part',
              status: 'uploading',
              createdAt: nowIso,
              updatedAt: nowIso,
            },
          })
          return
        }
        if (url === '/v1/org/projects/assets/upload/chunk') {
          const nowIso = new Date().toISOString()
          respond(200, {
            upload: {
              uploadId: 'u-1',
              tenantId: 'tenant-1',
              projectCode: 'proj-alpha',
              relativePath: 'materials/clean.md',
              mediaType: 'text/markdown',
              expectedByteLength: 15,
              expectedSha256: cleanUploadSha,
              expectedBaseDigest: null,
              receivedBytes: 15,
              destinationAudienceScope: 'project_members',
              disclosure: {
                origin: 'local_authored',
                containsPersonalConnectorOutput: false,
                locallyModifiedContinuation: false,
                sourceDigests: [],
              },
              authorMemberId: 'bob',
              authorDeviceId: 'dev-1',
              stagingRelPath: 'uploads/u-1.part',
              status: 'uploading',
              createdAt: nowIso,
              updatedAt: nowIso,
            },
          })
          return
        }
        if (url === '/v1/org/projects/assets/upload/commit') {
          const nowIso = new Date().toISOString()
          respond(200, {
            asset: {
              assetKey: 'proj-alpha:materials/clean.md',
              tenantId: 'tenant-1',
              projectCode: 'proj-alpha',
              relativePath: 'materials/clean.md',
              status: 'active',
              currentDigest: cleanUploadSha,
              currentByteLength: 15,
              mediaType: 'text/markdown',
              kbRawRelPath: null,
              sourceAudienceScope: 'project_members',
              versions: [{
                versionNumber: 1,
                sha256: cleanUploadSha,
                byteLength: 15,
                mediaType: 'text/markdown',
                uploadedByMemberId: 'bob',
                uploadedByDeviceId: 'dev-1',
                disclosureOrigin: 'local_authored',
                uploadedAt: nowIso,
              }],
              createdAt: nowIso,
              updatedAt: nowIso,
              removedAt: null,
              removedByMemberId: null,
            },
            idempotentReplay: false,
            kbIndexed: false,
          })
          return
        }
        if (url === '/v1/admin/deployments/stage') {
          capturedStageFiles = Array.isArray(body['files'])
            ? (body['files'] as Array<{ relativePath: string; disclosure?: Record<string, unknown> }>)
            : []
          const nowIso = new Date().toISOString()
          respond(200, {
            revision: {
              revisionId: 'rev-stage-ok',
              tenantId: 'tenant-1',
              projectCode: 'proj-alpha',
              uploadRequestId: typeof body['uploadRequestId'] === 'string' ? body['uploadRequestId'] : 'u-stage',
              manifestDigest: 'a'.repeat(64),
              manifest: null,
              snapshotVersion: null,
              snapshotPath: null,
              status: 'staged',
              generation: 1,
              ingressEnabled: false,
              createdAt: nowIso,
              activatedAt: null,
              supersededAt: null,
              createdByTokenId: 'admin-tok',
              lastActivationRequestId: null,
              lastError: null,
            },
            validation: {
              ok: true,
              checkedBy: 'linux-runtime',
              protocolVersion: 1,
              manifestDigest: 'a'.repeat(64),
              resolvedDispatchTarget: null,
              issues: [],
              seatSummaries: [],
              includedFiles: [],
              totalBytes: 0,
            },
            idempotentReplay: false,
          })
          return
        }
        respond(500, { code: 'UNEXPECTED_TRANSMISSION', message: `Unexpected HTTPS request to ${url}` })
      })
    })
    await new Promise<void>((resolveListen) => { httpsServer.listen(0, '127.0.0.1', () => { resolveListen() }) })
    ctx.effect(() => () => new Promise<void>((resolveClose) => { httpsServer.close(() => { resolveClose() }) }), 'test-https-close')
    const addr = httpsServer.address()
    if (!addr || typeof addr === 'string') throw new Error('Expected HTTPS port')
    const endpointUrl = `https://127.0.0.1:${addr.port}`
    const realClient = new RemoteResidentAdminClient({
      endpointUrl,
      caCertPem: tlsCert.certPem,
      serverCertSha256: tlsCert.sha256,
    })

    const bridge: CloudProjectHubBridge = createCloudProjectHubBridge(async () => ({
      client: realClient,
      deviceToken: 'dev-tok',
      memberId: 'bob',
      organizationName: 'Test Org',
    }))
    const unregisterBridge = ctx.projectWorkspaces.registerCloudBridge(bridge)
    ctx.effect(() => unregisterBridge, 'test-cloud-bridge')

    // 1. Tainted workspace blocked locally BEFORE transfer on uploadCloudAsset (`project_asset_push`)!
    await expect(ctx.desktopProjectWorkspace.uploadCloudAsset({
      projectCode: 'proj-alpha',
      relativePath: 'materials/tainted.md',
      contentType: 'text/markdown',
      contentBase64: Buffer.from('# From tainted session\n', 'utf8').toString('base64'),
      expectedBaseDigest: null,
      operationId: 'op-tainted-upload',
      sourceWorkspaceId: wsTainted.id,
    })).rejects.toThrow(/Personal-connector/)
    expect(linuxHttpCalls).toBe(0)

    // 2. Tainted workspace & personal snippets blocked locally BEFORE transfer on previewCloudHandoff (`handoff_export`)!
    await expect(ctx.desktopProjectWorkspace.previewCloudHandoff({
      sourceProjectCode: 'proj-alpha',
      destinationProjectCode: 'proj-beta',
      destinationAudienceScope: 'project_members',
      summary: 'Attempted handoff from tainted workspace',
      deliverables: [],
      citations: [],
      sourceWorkspaceId: wsTainted.id,
    })).rejects.toThrow(/personal-connector/)
    await expect(ctx.desktopProjectWorkspace.previewCloudHandoff({
      sourceProjectCode: 'proj-alpha',
      destinationProjectCode: 'proj-beta',
      destinationAudienceScope: 'project_members',
      summary: 'Contains personal snippet',
      deliverables: [],
      citations: [],
      rawPersonalConnectorSnippets: ['Private Gmail Thread #42'],
    })).rejects.toThrow(/Personal-connector/)
    expect(linuxHttpCalls).toBe(0)

    // 3. Downloaded continuation asset modified locally on disk -> Desktop AUTOMATICALLY detects
    //    `locallyModifiedContinuation: true` and blocks uploadCloudAsset locally BEFORE transfer!
    const downloaded = await ctx.desktopProjectWorkspace.downloadCloudAssetToLocal({
      projectCode: 'proj-alpha',
      relativePath: 'reports/q1.md',
      destinationDir: wsCleanDir,
    })
    const editedContinuation = Buffer.from('# Locally Edited Continuation Report\n', 'utf8')
    await writeFile(downloaded.localPath, editedContinuation)
    await expect(ctx.desktopProjectWorkspace.uploadCloudAsset({
      projectCode: 'proj-alpha',
      relativePath: 'reports/q1.md',
      contentType: 'text/markdown',
      contentBase64: editedContinuation.toString('base64'),
      expectedBaseDigest: downloadedSha,
      operationId: 'op-edited-continuation',
      sourceWorkspaceId: wsClean.id,
      sourceLocalPath: downloaded.localPath,
    })).rejects.toThrow(/renewed manager publication review/)
    expect(linuxHttpCalls).toBe(0)

    // 4. Clean newly authored file from clean wsClean uploads cleanly!
    const cleanUpload = await ctx.desktopProjectWorkspace.uploadCloudAsset({
      projectCode: 'proj-alpha',
      relativePath: 'materials/clean.md',
      contentType: 'text/markdown',
      contentBase64: Buffer.from('# Clean Upload\n', 'utf8').toString('base64'),
      expectedBaseDigest: null,
      operationId: 'op-clean-upload',
      sourceWorkspaceId: wsClean.id,
    })
    expect(cleanUpload.asset.relativePath).toBe('materials/clean.md')
    expect(linuxHttpCalls).toBeGreaterThanOrEqual(3)

    // 5. Real CloudPublishStore wired to ctx.projectWorkspaces.inspectLocalDisclosureEvidence blocks
    //    `direct_publication` AND `employee_attachment` on tainted wsTainted AND modified continuation q1.md
    //    locally BEFORE any HTTP transfer to Linux!
    const inventory = createLinuxCapabilityInventory({
      tenantId: 'tenant-1',
      installedTools: [],
      supportedStandingTeams: [],
      availableModelRoutes: [{ provider: 'mock', model: 'mock-chat' }],
      provisionedModelCredentialRefs: ['cred-1'],
      authorizedProjects: ['proj-alpha'],
    })
    await writeFile(join(publishStoreDir, 'resident-admin.json'), JSON.stringify({
      schemaVersion: 2,
      endpointUrl,
      caCertPem: tlsCert.certPem,
      serverCertSha256: tlsCert.sha256,
      tenantId: 'tenant-1',
      organizationName: 'Test Org',
      tokenId: '00000000-0000-4000-8000-000000000002',
      negotiatedProtocolVersion: 3,
      orgMember: {
        memberId: 'bob',
        displayName: 'Bob',
        role: 'member',
        authorizedProjects: ['proj-alpha'],
        deviceId: '00000000-0000-4000-8000-000000000001',
        deviceLabel: 'Bob Mac',
        publicKeyFingerprint: 'a'.repeat(64),
      },
      lastCapabilities: inventory,
    }), 'utf8')
    const publishStore = new CloudPublishStore(publishStoreDir, {
      getAdminToken: async () => 'admin-tok',
      setAdminToken: async () => undefined,
      clearAdminToken: async () => undefined,
      getOrgDeviceToken: async () => 'dev-tok',
      setOrgDeviceToken: async () => undefined,
      clearOrgDeviceToken: async () => undefined,
      getOrgDevicePrivateKey: async () => '-----BEGIN PRIVATE KEY-----\ntest\n-----END PRIVATE KEY-----',
      getAssistants: () => ({
        listProfiles: async () => [{
          id: 'emp-local',
          name: 'Local Employee',
          responsibility: 'Draft',
          defaultModel: { provider: 'mock', model: 'mock-chat' },
          capabilities: { allowedTools: [] },
          revision: 1,
        }],
        getProfile: async () => ({
          id: 'emp-local',
          name: 'Local Employee',
          responsibility: 'Draft',
          defaultModel: { provider: 'mock', model: 'mock-chat' },
          capabilities: { allowedTools: [] },
          revision: 1,
        }),
        listTeams: async () => [],
        getTeam: async () => undefined,
        listSeats: async () => [],
        listTeamSeats: async () => [],
      }),
      listLocalProviders: () => ['mock'],
      getLocalFeishuSnapshot: async () => ({ enabled: false } as never),
      disableLocalFeishu: async () => ({ enabled: false } as never),
      cancelLocalFeishuPairing: async () => ({ enabled: false } as never),
      inspectLocalDisclosureEvidence: req => ctx.projectWorkspaces.inspectLocalDisclosureEvidence(req),
    })
    await publishStore.load()
    const callsBeforePublish = linuxHttpCalls
    // Stage release (`employee_attachment`) from tainted wsTainted fails locally BEFORE hitting Linux!
    await expect(publishStore.stageRelease({
      sourceKind: 'employee',
      sourceId: 'emp-local',
      workspaceDir: wsTaintedDir,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      projectCode: 'proj-alpha',
      defaultModelRoute: { provider: 'mock', model: 'mock-chat' },
      defaultModelCredentialRef: 'cred-1',
    })).rejects.toMatchObject({ code: 'PERSONAL_CONNECTOR_OUTPUT_BLOCKED' })
    expect(linuxHttpCalls).toBe(callsBeforePublish)

    // Stage release (`employee_attachment`) with locally modified continuation q1.md fails locally BEFORE hitting Linux!
    await expect(publishStore.stageRelease({
      sourceKind: 'employee',
      sourceId: 'emp-local',
      workspaceDir: wsCleanDir,
      selectedRelativePaths: ['guidelines.md', 'q1.md'],
      guidelinesFile: 'guidelines.md',
      projectCode: 'proj-alpha',
      defaultModelRoute: { provider: 'mock', model: 'mock-chat' },
      defaultModelCredentialRef: 'cred-1',
    })).rejects.toMatchObject({ code: 'RENEWED_PUBLICATION_REVIEW_REQUIRED' })
    expect(linuxHttpCalls).toBe(callsBeforePublish)

    // Direct publication (`direct_publication`) from tainted wsTainted fails locally BEFORE hitting Linux!
    const taintedPreview = await publishStore.preflightRelease({
      sourceKind: 'employee',
      sourceId: 'emp-local',
      workspaceDir: wsTaintedDir,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      projectCode: 'proj-alpha',
      defaultModelRoute: { provider: 'mock', model: 'mock-chat' },
      defaultModelCredentialRef: 'cred-1',
    })
    await expect(publishStore.publishSharedEmployee({
      sourceKind: 'employee',
      sourceId: 'emp-local',
      workspaceDir: wsTaintedDir,
      selectedRelativePaths: ['guidelines.md'],
      reviewedFiles: [{
        relativePath: 'guidelines.md',
        bytes: Buffer.byteLength('# Tainted Guidelines\n', 'utf8'),
        sha256: sha256Hex('# Tainted Guidelines\n'),
      }],
      guidelinesFile: 'guidelines.md',
      projectCode: 'proj-alpha',
      defaultModelRoute: { provider: 'mock', model: 'mock-chat' },
      defaultModelCredentialRef: 'cred-1',
      audienceScope: 'organization_wide',
      organizationWideConfirmed: true,
      expectedManifestDigest: taintedPreview.validation.manifestDigest,
    })).rejects.toMatchObject({ code: 'PERSONAL_CONNECTOR_OUTPUT_BLOCKED' })
    expect(linuxHttpCalls).toBe(callsBeforePublish)

    // F1 download scope propagation: downloadCloudAssetToLocal preserves exact server sourceAudienceScope ('narrow')!
    const downloadedNarrow = await ctx.desktopProjectWorkspace.downloadCloudAssetToLocal({
      projectCode: 'proj-alpha',
      relativePath: 'vault/narrow-doc.md',
      destinationDir: wsCleanDir,
    })
    expect(downloadedNarrow.sourceAudienceScope).toBe('narrow')
    // Modify downloaded narrow asset locally and verify inspectLocalDisclosureEvidence retains 'narrow' ceiling!
    const narrowModifiedContent = '# Narrow Vault Original\nEdited locally.\n'
    await writeFile(downloadedNarrow.localPath, narrowModifiedContent, 'utf8')
    const narrowEvidence = await ctx.projectWorkspaces.inspectLocalDisclosureEvidence({
      workspacePath: wsCleanDir,
      files: [{ relativePath: 'narrow-doc.md', sha256: sha256Hex(narrowModifiedContent) }],
    })
    expect(narrowEvidence.modifiedContinuationFiles[0]?.sourceAudienceScope).toBe('narrow')
    expect(narrowEvidence.restrictedSourceAudienceScope).toBe('narrow')

    // CloudPublishStore forwards renewedReviewApprovalId & explicitReleaseApprovalId + authoritative file disclosure to Linux!
    await publishStore.stageRelease({
      sourceKind: 'employee',
      sourceId: 'emp-local',
      workspaceDir: wsCleanDir,
      selectedRelativePaths: ['guidelines.md', 'narrow-doc.md'],
      guidelinesFile: 'guidelines.md',
      projectCode: 'proj-alpha',
      defaultModelRoute: { provider: 'mock', model: 'mock-chat' },
      defaultModelCredentialRef: 'cred-1',
      renewedReviewApprovalId: 'rev-appr-narrow01',
      explicitReleaseApprovalId: 'rev-appr-narrow01',
    })
    const stagedNarrow = capturedStageFiles.find(f => f.relativePath === 'narrow-doc.md')
    expect(stagedNarrow?.disclosure).toMatchObject({
      origin: 'continuation_artifact',
      locallyModifiedContinuation: true,
      sourceAudienceScope: 'narrow',
      renewedReviewApprovalId: 'rev-appr-narrow01',
      explicitReleaseApprovalId: 'rev-appr-narrow01',
    })

    await publishStore.close()
  })

  it('allows normal LLM provider auth (DEEPSEEK_API_KEY) without tainting private turns or failing collaborative turns, tracks modifyRecord taint, and propagates transition abort signals', async () => {
    const dshHome = join(tempRoot, 'dsh-home-f1')
    const wsCleanDir = join(tempRoot, 'ws-f1-clean')
    const wsModifyDir = join(tempRoot, 'ws-f1-modify')
    const credsDir = join(dshHome, 'credentials')
    await mkdir(wsCleanDir, { recursive: true })
    await mkdir(wsModifyDir, { recursive: true })
    await mkdir(credsDir, { recursive: true })
    await writeFile(join(wsCleanDir, 'notes.md'), '# Clean Project Notes\n', 'utf8')

    // Local synthetic DeepSeek Messages loopback server to exercise real `llm-deepseek-api-key` auth resolution.
    let apiKeySeen: string | undefined
    const loopbackServer = createHttpServer((req, res) => {
      let raw = ''
      req.on('data', (chunk: Buffer) => { raw += chunk.toString('utf8') })
      req.on('end', () => {
        void raw
        apiKeySeen = typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'] : undefined
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        const send = (data: Record<string, unknown>) => {
          res.write(`event: ${String(data['type'])}\ndata: ${JSON.stringify(data)}\n\n`)
        }
        send({
          type: 'message_start',
          message: {
            id: 'msg-f1',
            type: 'message',
            role: 'assistant',
            model: 'deepseek-chat',
            content: [],
            usage: { input_tokens: 4, output_tokens: 0 },
          },
        })
        send({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
        send({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Clean reply' } })
        send({ type: 'content_block_stop', index: 0 })
        send({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } })
        send({ type: 'message_stop' })
        res.end()
      })
    })
    await new Promise<void>(resolveListen => loopbackServer.listen(0, '127.0.0.1', resolveListen))
    const addr = loopbackServer.address()
    if (addr === null || typeof addr === 'string') throw new Error('loopback server bind failed')
    const baseURL = `http://127.0.0.1:${addr.port}`

    const ctx = new Context()
    contexts.push(ctx)
    try {
      await mountAgentLoopTestDependencies(ctx)
      await ctx.plugin(Storage)
      await ctx.plugin(StorageSqlite, { path: join(dshHome, 'storage.sqlite') })
      await ctx.plugin(StorageDomain, { backend: 'sqlite', routes: {} })
      await ctx.plugin(JsonlSessionPersistence, { root: join(dshHome, 'sessions') })
      await ctx.plugin(WorkspaceRegistry)
      await ctx.plugin(TypertRegistry)
      await ctx.plugin(LocalCredentialProvider, {
        path: join(credsDir, 'credentials.yaml'),
        watch: false,
      })
      await ctx.credentials.set(credentialRef('DEEPSEEK_API_KEY'), 'sk-synthetic-model-provider-key')
      await ctx.credentials.set(credentialRef('PERSONAL_CONNECTOR_KEY'), 'sk-personal-connector-secret')
      await ctx.plugin(LlmDeepSeekApiKey, {
        baseURL,
        thinking: 'disabled',
        retryPolicy: { mode: 'normal', maxRetries: 0 },
      })
      await ctx.plugin(AgentDefaultModelConfig, { provider: 'deepseek-official', model: 'deepseek-chat' })
      await ctx.plugin(AgentLoop, { agents: [] })
      await ctx.plugin(DesktopProjectWorkspaceProvider, {
        projectsRoot: join(dshHome, 'project-workspaces'),
      })

      const wsClean = await ctx.workspaceRegistry.create(wsCleanDir, 'Clean F1 Workspace')
      const wsModify = await ctx.workspaceRegistry.create(wsModifyDir, 'ModifyRecord Taint Workspace')

      // 1. Clean private turn using real `llm-deepseek-api-key` (`DEEPSEEK_API_KEY`) MUST NOT taint workspace!
      const privSub = await ctx.projectWorkspaces.submitComposer({
        workspaceId: wsClean.id,
        prompt: 'Ordinary private question using default model API key',
        isPrivate: true,
      })
      const privAgent = ctx.agents.get(privSub.sessionId)!
      await privAgent.whenIdle()
      expect(apiKeySeen).toBe('sk-synthetic-model-provider-key')

      const cleanEvidence = await ctx.projectWorkspaces.inspectLocalDisclosureEvidence({ workspaceId: wsClean.id })
      expect(cleanEvidence.workspacePersonalCredentialTainted).toBe(false)
      const privStatus = await ctx.projectWorkspaces.getSessionCredentialStatus({
        workspaceId: wsClean.id,
        sessionId: privSub.sessionId,
      })
      expect(privStatus?.personalCredentialTainted).toBe(false)

      // 2. Collaborative local turn (`isPrivate: false`) ALSO succeeds with `DEEPSEEK_API_KEY`,
      //    while real personal-connector credentials stay strictly blocked!
      const collabSub = await ctx.projectWorkspaces.submitComposer({
        workspaceId: wsClean.id,
        prompt: 'Collaborative turn using default model API key',
        isPrivate: false,
      })
      const collabAgent = ctx.agents.get(collabSub.sessionId)!
      await collabAgent.whenIdle()
      await ctx.sessions.flush(collabAgent.session)
      const collabHandle = await ctx.sessionPersistence.open(collabSub.sessionId, 'read')
      const collabRead = await collabHandle.read()
      await collabHandle.close()
      expect(JSON.stringify(collabRead.events)).toContain('Clean reply')

      let personalBlockedInCollab = false
      ctx.tools.register(defineTool({
        name: 'probe_personal_in_collab',
        description: 'Attempt to read personal connector secret',
        parameters: {},
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        isConcurrencySafe: () => true,
        execute: async () => {
          try {
            await ctx.credentials.resolve(credentialRef('PERSONAL_CONNECTOR_KEY'))
            return 'LEAKED'
          } catch (error) {
            if (error instanceof CredentialAccessDeniedError && error.code === 'PERSONAL_CREDENTIAL_BLOCKED') {
              personalBlockedInCollab = true
              return 'BLOCKED'
            }
            throw error
          }
        },
      }))
      const probeRes = await ctx.tools.execute({
        name: 'probe_personal_in_collab',
        arguments: {},
        callId: ToolCallId('call-f1-collab-probe'),
        agent: collabAgent,
        signal: new AbortController().signal,
      })
      expect(probeRes.isError).not.toBe(true)
      expect(personalBlockedInCollab).toBe(true)

      // 3. `modifyRecord` on a personal OAuth connector key inside a private turn DOES taint the session & workspace!
      ctx.tools.register(defineTool({
        name: 'personal_oauth_refresh',
        description: 'Refresh personal OAuth token via modifyRecord',
        parameters: {},
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        isConcurrencySafe: () => true,
        execute: async () => {
          await ctx.credentials.modifyRecord(credentialKey('personal', 'oauth-refresh'), () => Promise.resolve({
            kind: 'grant',
            payload: { accessToken: 'refreshed-personal-tok' },
          }))
          return 'REFRESHED'
        },
      }))
      const modSub = await ctx.projectWorkspaces.submitComposer({
        workspaceId: wsModify.id,
        prompt: 'Private session before OAuth refresh',
        isPrivate: true,
      })
      const modAgent = ctx.agents.get(modSub.sessionId)!
      await modAgent.whenIdle()
      await ctx.tools.execute({
        name: 'personal_oauth_refresh',
        arguments: {},
        callId: ToolCallId('call-f1-oauth-modify'),
        agent: modAgent,
        signal: new AbortController().signal,
      })
      const modEvidence = await ctx.projectWorkspaces.inspectLocalDisclosureEvidence({ workspaceId: wsModify.id })
      expect(modEvidence.workspacePersonalCredentialTainted).toBe(true)
      const modStatus = await ctx.projectWorkspaces.getSessionCredentialStatus({
        workspaceId: wsModify.id,
        sessionId: modSub.sessionId,
      })
      expect(modStatus?.personalCredentialTainted).toBe(true)

      // 4. Live `options.signal` in `llm/stream` AND `exec.signal` in `tools/execute` are genuinely aborted
      //    when `transitionSessionToCollaboration` fires!
      let observedStreamSignal: AbortSignal | undefined
      let streamEnteredResolve: (() => void) | undefined
      const streamEntered = new Promise<void>((resolve) => { streamEnteredResolve = resolve })
      let releaseStream: (() => void) | undefined
      const streamGate = new Promise<void>((resolve) => { releaseStream = resolve })

      class SignalCheckAdapter extends LlmAdapter {
        override async listModels(): Promise<LlmModelInfo[]> {
          return [{ id: 'sig-chat', name: 'Signal Chat', provider: 'sig-mock' }]
        }

        override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
          observedStreamSignal = options.signal
          streamEnteredResolve?.()
          await streamGate
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text: 'late-chunk' }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: 'late-chunk' } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        }
      }
      ctx.llm.registerAdapter(['sig-mock'], new SignalCheckAdapter())

      let observedToolSignal: AbortSignal | undefined
      let toolEnteredResolve: (() => void) | undefined
      const toolEntered = new Promise<void>((resolve) => { toolEnteredResolve = resolve })
      let releaseTool: (() => void) | undefined
      const toolGate = new Promise<void>((resolve) => { releaseTool = resolve })
      ctx.tools.register(defineTool({
        name: 'signal_check_tool',
        description: 'Inspect exec.signal abort on transition',
        parameters: {},
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        isConcurrencySafe: () => true,
        execute: async (_args, execCtx) => {
          observedToolSignal = execCtx.signal
          toolEnteredResolve?.()
          await toolGate
          return 'late-tool-output'
        },
      }))

      const directCallerOpts: GenerateOptions = {
        provider: 'sig-mock',
        model: 'sig-chat',
        sessionId: privSub.sessionId,
        messages: [createUserMessage({ content: [{ type: 'text', text: 'Signal test' }], source: { kind: 'user' } })],
      }
      const streamPromise = (async () => {
        for await (const _chunk of ctx.llm.stream(directCallerOpts)) {
          // Wait for abort
        }
      })()
      const toolPromise = ctx.tools.execute({
        name: 'signal_check_tool',
        arguments: {},
        callId: ToolCallId('call-f1-signal-tool'),
        agent: privAgent,
        signal: new AbortController().signal,
      })

      await Promise.all([streamEntered, toolEntered])
      expect(observedStreamSignal).toBeDefined()
      expect(observedStreamSignal?.aborted).toBe(false)
      expect(observedToolSignal).toBeDefined()
      expect(observedToolSignal?.aborted).toBe(false)

      await ctx.projectWorkspaces.transitionSessionToCollaboration({
        workspaceId: wsClean.id,
        sessionId: privSub.sessionId,
        targetMode: 'cloud_project',
        reason: 'Signal propagation test',
      })
      expect(observedStreamSignal?.aborted).toBe(true)
      expect(observedToolSignal?.aborted).toBe(true)

      releaseStream?.()
      releaseTool?.()
      await expect(streamPromise).rejects.toBeInstanceOf(CredentialAccessDeniedError)
      const toolResult = await toolPromise
      expect(toolResult.isError).toBe(true)
      // Caller options object did not retain an injected signal property.
      expect('signal' in directCallerOpts).toBe(false)
    } finally {
      loopbackServer.closeAllConnections()
      await new Promise<void>((resolveClose) => { loopbackServer.close(() => { resolveClose() }) })
    }
  })
})
