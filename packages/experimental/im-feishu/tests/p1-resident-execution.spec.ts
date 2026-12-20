/**
 * Real resident execution qualification for Core P1 single-employee and standing-team
 * (`document`, `case`, `comms`) project assignments through the mounted `im-runtime` plugin,
 * real `AgentLoop`, real `TeamService` (`agent-team`) provisioner, real project workspace tools,
 * real `LocalCredentialProvider` task-scope blocking, and a deterministic loopback HTTP model server.
 */

import { execFile as execFileCb } from 'node:child_process'
import { createHash, X509Certificate } from 'node:crypto'
import { existsSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { CredentialAccessDeniedError, credentialRef } from '@deepseek-ai/dsh-credentials'
import LocalCredentialProvider from '@deepseek-ai/dsh-credentials-local'
import {
  LlmAdapter,
  ToolCallId,
  type GenerateOptions,
  type LlmModelInfo,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import Storage from '@deepseek-ai/dsh-storage'
import SubagentService from '@deepseek-ai/dsh-subagent'
import * as SubagentFork from '@deepseek-ai/dsh-subagent-fork-in-process'
import * as SubagentSpawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import { defineTool } from '@deepseek-ai/dsh-tools'
import * as ToolAskUser from '@deepseek-ai/dsh-tool-ask-user'
import UserApproval from '@deepseek-ai/dsh-user-approval'
import UserQuestion from '@deepseek-ai/dsh-user-questions'
import TeamService from '@deepseek-ai/dsh-experimental-agent-team'
import * as ToolAgentTeam from '@deepseek-ai/dsh-experimental-tool-agent-team'
import { TestSessionQuery } from '../../agent-team/tests/test-session-query.ts'
import * as runtimePlugin from '../src/runtime-plugin.ts'
import {
  PRIVATE_PILOT_TOOLS,
  PROJECT_ASSET_PULL_TOOL,
  PROJECT_ASSET_PUSH_TOOL,
  PROJECT_KB_READ_TOOL,
  PROJECT_KB_RETRIEVE_TOOL,
  PROJECT_MATERIAL_TOOLS,
  PROJECT_PLAN_MUTATE_TOOL,
  PROJECT_PLAN_QUERY_TOOL,
  ProjectKbWorker,
  ProjectKbWorkerError,
  RemoteResidentAdminClient,
  TEAM_LEAD_PILOT_TOOLS,
  TEAM_SEAT_PILOT_TOOLS,
  V6_CLOUD_RELEASE_MANIFEST_VERSIONS,
  createLinuxCapabilityInventory,
  deriveCloudReleaseFromLocalAuthoring,
  generateDeviceKeyPair,
  initAdminRegister,
  signDeviceProof,
  standingTeamSeats,
  type CloudProjectAssignmentRecord,
  type SupportedStandingTeamId,
} from '../src/index.ts'

async function waitForAssignmentSettled(
  client: RemoteResidentAdminClient,
  deviceToken: string,
  projectCode: string,
  assignmentId: string,
  initial: CloudProjectAssignmentRecord,
  maxAttempts = 120,
  intervalMs = 50,
): Promise<CloudProjectAssignmentRecord> {
  let current = initial
  for (
    let i = 0;
    (current.status === 'pending_admission' || current.status === 'admitted' || current.status === 'running')
    && i < maxAttempts;
    i += 1
  ) {
    await new Promise(resolveWait => setTimeout(resolveWait, intervalMs))
    current = await client.getProjectAssignment(deviceToken, { projectCode, assignmentId })
  }
  return current
}

const execFile = promisify(execFileCb)
const ROUTE_A = { provider: 'deepseek-official', model: 'deepseek-chat' } as const
const ROUTE_B = { provider: 'deepseek-official', model: 'deepseek-reasoner' } as const

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    try {
      await fn()
    } catch {
      // Best-effort test cleanup.
    }
  }
})

async function generateTestCert(dir: string): Promise<{ certPath: string; keyPath: string; caPem: string; sha256: string }> {
  const certPath = join(dir, 'server.crt')
  const keyPath = join(dir, 'server.key')
  await execFile('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-keyout', keyPath, '-out', certPath, '-days', '2', '-nodes',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost',
  ])
  await chmod(keyPath, 0o600)
  const caPem = await readFile(certPath, 'utf8')
  const sha256 = new X509Certificate(caPem).fingerprint256.replaceAll(':', '').toLowerCase()
  return { certPath, keyPath, caPem, sha256 }
}

interface LoopbackModelRequest {
  readonly model: string
  readonly sessionId?: string
  readonly promptText: string
  readonly toolResults: readonly { readonly toolName: string; readonly text: string }[]
  readonly stepIndex: number
}

interface LoopbackModelResponse {
  readonly kind: 'tool_call' | 'text'
  readonly toolName?: string
  readonly toolArgs?: Record<string, unknown>
  readonly text?: string
}

/**
 * Deterministic loopback HTTP server + `LlmAdapter` so real model invocations cross a real
 * loopback TCP boundary without ever making external network requests.
 */
async function startLoopbackModelEndpoint(
  handler: (req: LoopbackModelRequest) => Promise<LoopbackModelResponse> | LoopbackModelResponse,
  onStreamEnter?: (options: GenerateOptions) => Promise<void> | void,
) {
  const recordedCalls: LoopbackModelRequest[] = []
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(chunk as Buffer))
    req.on('end', () => {
      void (async () => {
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as LoopbackModelRequest
          recordedCalls.push(parsed)
          const reply = await handler(parsed)
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify(reply))
        } catch (error) {
          res.writeHead(500, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
        }
      })()
    })
  })
  await new Promise<void>((resolveListen) => {
    server.listen(0, '127.0.0.1', () => { resolveListen() })
  })
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('Loopback model server failed to bind')
  const endpointUrl = `http://127.0.0.1:${addr.port}/v1/chat`
  cleanups.push(() => new Promise<void>((resolveClose) => { server.close(() => { resolveClose() }) }))

  class LoopbackHttpLlmAdapter extends LlmAdapter {
    override async listModels(): Promise<LlmModelInfo[]> {
      return [
        { provider: ROUTE_A.provider, id: ROUTE_A.model, name: 'Loopback Chat' },
        { provider: ROUTE_B.provider, id: ROUTE_B.model, name: 'Loopback Reasoner' },
      ]
    }

    override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
      if (onStreamEnter !== undefined) {
        await onStreamEnter(options)
      }
      const promptParts: string[] = []
      const toolResults: { readonly toolName: string; readonly text: string }[] = []
      const callNames = new Map<string, string>()
      let assistantTurns = 0
      for (const msg of options.messages) {
        if (msg.role === 'user') {
          for (const block of msg.content) {
            if (block.type === 'text') promptParts.push(block.text)
          }
        } else if (msg.role === 'assistant') {
          assistantTurns += 1
          for (const block of msg.content) {
            if (block.type === 'tool-call') {
              callNames.set(block.id, block.name)
            }
          }
        } else if (msg.role === 'tool') {
          const text = msg.content.map(c => (c.type === 'text' ? c.text : '')).join('\n')
          toolResults.push({ toolName: callNames.get(msg.toolCallId) ?? 'unknown', text })
        }
      }
      const response = await fetch(endpointUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: options.model,
          sessionId: options.sessionId,
          promptText: promptParts.join('\n'),
          toolResults,
          stepIndex: assistantTurns,
        }),
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      })
      if (!response.ok) {
        throw new Error(`Loopback model HTTP ${response.status}`)
      }
      const reply = (await response.json()) as LoopbackModelResponse
      if (reply.kind === 'tool_call' && reply.toolName !== undefined) {
        const callId = ToolCallId(`call-${recordedCalls.length}-${assistantTurns}`)
        const argumentsJson = JSON.stringify(reply.toolArgs ?? {})
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield {
          type: 'block-end',
          index: 0,
          block: {
            type: 'tool-call',
            id: callId,
            name: reply.toolName,
            arguments: argumentsJson,
          },
        }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      const text = reply.text ?? 'LOOPBACK_EMPTY'
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }

  return { endpointUrl, recordedCalls, adapter: new LoopbackHttpLlmAdapter() }
}

function registerBasicFileTools(ctx: Context): void {
  for (const name of ['read', 'write', 'edit'] as const) {
    ctx.tools.register(defineTool({
      name,
      description: `Stub ${name} tool for resident execution qualification`,
      parameters: { file_path: { type: 'string', description: 'Target file path' } },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      isConcurrencySafe: () => name === 'read',
      execute: async (args) => {
        if (name === 'read' && typeof args['file_path'] === 'string') {
          return await readFile(args['file_path'], 'utf8')
        }
        return `${name}:ok`
      },
    }))
  }
}

async function mountRealResident(options: {
  readonly root: string
  readonly tenantId: string
  readonly cert: { certPath: string; keyPath: string; caPem: string; sha256: string }
  readonly registerPath: string
  readonly adapter: LlmAdapter | null
  readonly kbWorker?: { readonly explicitPythonBin: string; readonly explicitSidecarPath: string }
  readonly withTeamProvisioner?: boolean
}) {
  const stateDir = join(options.root, 'state')
  const sessionsDir = join(options.root, 'sessions')
  const cwdDir = join(options.root, 'cwd')
  const credsPath = join(options.root, '.credentials.yaml')
  const socketPath = join(options.root, `t${Math.random().toString(36).slice(2, 6)}.sock`)
  await mkdir(stateDir, { recursive: true, mode: 0o700 })
  await chmod(stateDir, 0o700)
  await mkdir(sessionsDir, { recursive: true, mode: 0o700 })
  await mkdir(cwdDir, { recursive: true, mode: 0o700 })
  await chmod(cwdDir, 0o700)

  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(LocalCredentialProvider, { path: credsPath, watch: false })
  await ctx.credentials.set(credentialRef('PERSONAL_GITHUB_TOKEN'), 'ghp_private_local_secret_12345')
  await ctx.credentials.set(credentialRef('DEEPSEEK_PROD_KEY'), 'sk_org_provisioned_12345')
  registerBasicFileTools(ctx)
  if (options.adapter !== null) {
    ctx.llm.registerAdapter(['deepseek-official'], options.adapter)
  }
  await ctx.plugin(JsonlSessionPersistence, { root: sessionsDir, compression: 'none' })
  await ctx.plugin(TestSessionQuery)
  await ctx.plugin(AgentLoop, { agents: [] })
  if (options.withTeamProvisioner !== false) {
    await ctx.plugin(SubagentService)
    await ctx.plugin(SubagentSpawn, { providerName: 'spawn' })
    await ctx.plugin(SubagentFork, { providerName: 'fork' })
    await ctx.plugin(TeamService, { institutionCatalogPath: join(options.root, 'institution-squads.json') })
    await ctx.plugin(ToolAgentTeam, { freshProvider: 'spawn', forkProvider: 'fork', requirePolicyApproval: true })
  }
  await ctx.plugin(Storage)
  await ctx.plugin(UserApproval)
  await ctx.plugin(UserQuestion)
  await ctx.plugin(ToolAskUser, { mode: 'timed', timeout: 30, useConfiguredTimeout: true })

  await ctx.plugin(runtimePlugin, {
    tenantId: options.tenantId,
    operatorIds: ['op-1'],
    stateDirectory: stateDir,
    cwd: cwdDir,
    socketPath,
    resident: true,
    modelSelection: ROUTE_A,
    adminTls: {
      host: '127.0.0.1',
      port: 0,
      certPath: options.cert.certPath,
      keyPath: options.cert.keyPath,
      adminRegisterPath: options.registerPath,
      authorizedProjects: ['proj-alpha', 'proj-beta'],
      availableModelRoutes: [ROUTE_A, ROUTE_B],
      provisionedModelCredentialRefs: ['DEEPSEEK_PROD_KEY'],
      ...(options.kbWorker !== undefined
        ? {
          projectWorkspace: {
            kbWorker: {
              ...options.kbWorker,
              requireConfinement: false,
            },
          },
        }
        : {}),
    },
  })

  const addr = ctx.get('imAdminTlsAddress')
  if (!addr) throw new Error('imAdminTlsAddress was not provided by im-runtime')
  const endpointUrl = `https://${addr.host}:${addr.port}`
  const client = new RemoteResidentAdminClient({
    endpointUrl,
    caCertPem: options.cert.caPem,
    serverCertSha256: options.cert.sha256,
  })
  const close = async () => {
    await ctx.fiber.dispose().catch(() => undefined)
  }
  return { ctx, client, endpointUrl, close, stateDir, sessionsDir }
}

describe('P1 real resident execution: published employees, standing teams (document/case/comms), tools, concurrency, withdrawal, and crash recovery', () => {
  it('executes published employee and standing teams document/case/comms via real resident AgentLoop & TeamService with real tools, credential blocking, supersession, concurrent retry deduplication, live withdrawal, crash recovery, and missing-LLM fail-loud', async () => {
    const root = await realpath(await mkdtemp('/tmp/p1e-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const tenantId = 'tenant-real-p1'
    const cert = await generateTestCert(root)
    const registerPath = join(root, 'admin-register.json')
    const mockSidecarPath = join(root, 'mock-sidecar.py')
    await writeFile(mockSidecarPath, `import hashlib, json, os, shutil, sys
req = json.loads(sys.stdin.read() or "{}")
cmd = req.get("command")
vault = req.get("vault", "")
if cmd == "self-test":
    print(json.dumps({"ok": True, "compound": True, "sqliteRuntime": True, "convertFile": True, "pypdf": True, "xlsx": True}))
elif cmd == "runtime-check":
    print(json.dumps({"ok": True, "fts5": True, "trigram": True}))
elif cmd == "bootstrap":
    os.makedirs(os.path.join(vault, "raw"), exist_ok=True)
    print(json.dumps({"ok": True}))
elif cmd == "ingest-file":
    src = req["path"]
    os.makedirs(os.path.join(vault, "raw"), exist_ok=True)
    rel = "raw/" + os.path.basename(src)
    shutil.copyfile(src, os.path.join(vault, rel))
    print(json.dumps({"ok": True, "rawRelPath": rel}))
elif cmd == "index-vault":
    print(json.dumps({"ok": True}))
elif cmd == "passage-search":
    q = req.get("query", "")
    raw_dir = os.path.join(vault, "raw")
    items = []
    if os.path.isdir(raw_dir):
        for fn in sorted(os.listdir(raw_dir)):
            full = os.path.join(raw_dir, fn)
            if not os.path.isfile(full): continue
            txt = open(full, "r", encoding="utf-8", errors="replace").read()
            if q in txt:
                digest = hashlib.sha256(txt.encode("utf-8")).hexdigest()
                items.append({"passageId": "p:" + fn, "path": "raw/" + fn, "text": txt, "verification": "source-verified", "sourceRevision": "sha256:" + digest, "score": 1.0})
    print(json.dumps({"ok": True, "items": items}))
elif cmd == "passage-read":
    pid = req.get("passageId", "")
    fn = pid[2:] if pid.startswith("p:") else pid
    full = os.path.join(vault, "raw", fn)
    txt = open(full, "r", encoding="utf-8", errors="replace").read()
    digest = hashlib.sha256(txt.encode("utf-8")).hexdigest()
    print(json.dumps({"ok": True, "items": [{"passageId": pid, "path": "raw/" + fn, "kind": "raw_passage", "text": txt, "sourceRevision": "sha256:" + digest}]}))
else:
    print(json.dumps({"ok": True}))
`, 'utf8')
    const pythonBin = ['/usr/bin/python3', '/opt/homebrew/bin/python3'].find(p => existsSync(p))
    if (!pythonBin) throw new Error('Expected python3 for explicit test sidecar fixture')
    const kbWorker = { explicitPythonBin: pythonBin, explicitSidecarPath: mockSidecarPath }
    await initAdminRegister({
      registerPath,
      tenantId,
      organizationName: 'Octopus Real Exec Org',
      firstAdmin: {
        memberId: 'alice',
        displayName: 'Alice Host Admin',
        sshPrincipal: 'alice@host',
        authorizedProjects: ['proj-alpha', 'proj-beta'],
      },
      hostActor: 'it-root',
    })

    let concurrentGateRelease: (() => void) | undefined
    let concurrentEnteredCount = 0
    let slowReceiptEnteredCount = 0
    let slowReceiptEnteredResolve: (() => void) | undefined
    const slowReceiptEntered = new Promise<void>((resolveReady) => { slowReceiptEnteredResolve = resolveReady })
    let slowReceiptGateRelease: (() => void) | undefined
    let cancelMidRunEnteredResolve: (() => void) | undefined
    const cancelMidRunEntered = new Promise<void>((resolveReady) => { cancelMidRunEnteredResolve = resolveReady })
    let cancelMidRunGateRelease: (() => void) | undefined
    let midTurnCrashEnteredResolve: (() => void) | undefined
    const midTurnCrashEntered = new Promise<void>((resolveReady) => { midTurnCrashEnteredResolve = resolveReady })
    let midTurnCrashGateRelease: (() => void) | undefined
    const recoveryPromptCounts = { pending: 0, admitted: 0, withdrawn: 0, interrupted: 0 }
    let withdrawalGateRelease: (() => void) | undefined
    let withdrawalEnteredPromiseResolve: (() => void) | undefined
    const withdrawalEntered = new Promise<void>((resolve) => { withdrawalEnteredPromiseResolve = resolve })
    let personalCredDeniedInsideExecution = false
    let activeCtxRef: Context | undefined

    const loopback = await startLoopbackModelEndpoint(async (req) => {
      // Single-employee tool-execution flow: query Plan, pull Asset, retrieve KB, push Asset, mutate Plan, then reply.
      if (req.promptText.includes('EXEC_EMP_TOOLS')) {
        if (req.stepIndex === 0) {
          return { kind: 'tool_call', toolName: PROJECT_PLAN_QUERY_TOOL, toolArgs: {} }
        }
        if (req.stepIndex === 1) {
          return { kind: 'tool_call', toolName: PROJECT_ASSET_PULL_TOOL, toolArgs: { relativePath: 'materials/ledger.md' } }
        }
        if (req.stepIndex === 2) {
          return { kind: 'tool_call', toolName: PROJECT_KB_RETRIEVE_TOOL, toolArgs: { query: 'ORCHARD_TOKEN_8421', layer: 'raw' } }
        }
        if (req.stepIndex === 3) {
          return {
            kind: 'tool_call',
            toolName: PROJECT_ASSET_PUSH_TOOL,
            toolArgs: {
              relativePath: 'reports/emp-out.md',
              mediaType: 'text/markdown',
              content: '# Employee Report\nDerived from ORCHARD_TOKEN_8421\n',
              operationId: 'emp-asset-push-1',
            },
          }
        }
        if (req.stepIndex === 4) {
          const planQueryText = req.toolResults.find(r => r.toolName === PROJECT_PLAN_QUERY_TOOL)?.text ?? '{}'
          const currentRevision = (() => {
            try {
              const parsed = JSON.parse(planQueryText) as { revision?: number }
              return typeof parsed.revision === 'number' ? parsed.revision : 1
            } catch {
              return 1
            }
          })()
          return {
            kind: 'tool_call',
            toolName: PROJECT_PLAN_MUTATE_TOOL,
            toolArgs: {
              expectedRevision: currentRevision,
              operationId: 'emp-tool-mutate-1',
              operationsJson: JSON.stringify([{
                kind: 'update_item',
                itemId: 'card-1',
                status: 'review',
              }]),
            },
          }
        }
        const pullResult = req.toolResults.find(r => r.toolName === PROJECT_ASSET_PULL_TOOL)?.text ?? ''
        const decoded = (() => {
          try {
            const parsed = JSON.parse(pullResult) as { dataBase64?: string }
            return parsed.dataBase64 ? Buffer.from(parsed.dataBase64, 'base64').toString('utf8').trim() : ''
          } catch {
            return ''
          }
        })()
        const kbResult = req.toolResults.find(r => r.toolName === PROJECT_KB_RETRIEVE_TOOL)?.text ?? ''
        const kbMatched = kbResult.includes('ORCHARD_TOKEN_8421') ? 'KB_OK' : 'KB_MISS'
        return { kind: 'text', text: `VERIFIED_EMP_ANSWER:${decoded}:${kbMatched}:PLAN_REV_2` }
      }

      // Standing-team flows (`document`, `case`, `comms`): Lead invokes project_plan_query & lists team agents -> verified answer.
      if (req.promptText.includes('EXEC_TEAM_')) {
        const match = req.promptText.match(/EXEC_TEAM_(document|case|comms)/)
        const teamName = match?.[1] ?? 'unknown'
        if (req.stepIndex === 0) {
          return { kind: 'tool_call', toolName: PROJECT_PLAN_QUERY_TOOL, toolArgs: {} }
        }
        if (req.stepIndex === 1) {
          return { kind: 'tool_call', toolName: 'list_agents', toolArgs: {} }
        }
        const agentsText = req.toolResults.find(r => r.toolName === 'list_agents')?.text ?? ''
        const seats = standingTeamSeats(teamName as SupportedStandingTeamId)
        const seatsFound = seats.filter(s => agentsText.includes(s)).length
        return { kind: 'text', text: `VERIFIED_TEAM_${teamName.toUpperCase()}:MODEL=${req.model}:SEATS_VISIBLE=${seatsFound}` }
      }

      // Concurrent retry deduplication test: wait on a gate to ensure concurrent retries overlap!
      if (req.promptText.includes('CONCURRENT_DEDUPE_TEST')) {
        concurrentEnteredCount += 1
        await new Promise<void>((resolveWait) => {
          concurrentGateRelease = resolveWait
          setTimeout(resolveWait, 120)
        })
        return { kind: 'text', text: `CONCURRENT_SINGLE_ANSWER_${req.model}` }
      }

      // Slow assignment receipt test: duration exceeds tight client HTTP timeout to prove immediate receipt!
      if (req.promptText.includes('SLOW_RECEIPT_TEST')) {
        slowReceiptEnteredCount += 1
        slowReceiptEnteredResolve?.()
        await new Promise<void>((resolveWait) => {
          slowReceiptGateRelease = resolveWait
          setTimeout(resolveWait, 1_400)
        })
        return { kind: 'text', text: 'SLOW_RECEIPT_COMPLETED' }
      }

      // Owner-initiated cancellation mid-run test.
      if (req.promptText.includes('CANCEL_MID_RUN')) {
        cancelMidRunEnteredResolve?.()
        await new Promise<void>((resolveWait) => {
          cancelMidRunGateRelease = resolveWait
          setTimeout(resolveWait, 5_000)
        })
        return { kind: 'text', text: 'SHOULD_BE_CANCELLED_BY_OWNER' }
      }

      // Pre-prompt startup crash recovery & mid-turn interrupted crash tests (Finding 5).
      if (req.promptText.includes('PRE_PROMPT_CRASH_PENDING_1')) {
        recoveryPromptCounts.pending += 1
        return { kind: 'text', text: 'RECOVERED_PRE_PROMPT_PENDING_1' }
      }
      if (req.promptText.includes('PRE_PROMPT_CRASH_ADMITTED_1')) {
        recoveryPromptCounts.admitted += 1
        return { kind: 'text', text: 'RECOVERED_PRE_PROMPT_ADMITTED_1' }
      }
      if (req.promptText.includes('PRE_PROMPT_CRASH_WITHDRAWN_1')) {
        recoveryPromptCounts.withdrawn += 1
        return { kind: 'text', text: 'SHOULD_NEVER_EXECUTE_WITHDRAWN' }
      }
      if (req.promptText.includes('CRASH_MID_TURN_INTERRUPTED')) {
        recoveryPromptCounts.interrupted += 1
        midTurnCrashEnteredResolve?.()
        await new Promise<void>((resolveWait) => {
          midTurnCrashGateRelease = resolveWait
          setTimeout(resolveWait, 5_000)
        })
        return { kind: 'text', text: 'SHOULD_NOT_AUTO_REPLAY_INTERRUPTED' }
      }

      // Withdrawal mid-run test: pause until test withdraws the target!
      if (req.promptText.includes('WITHDRAWAL_MID_RUN')) {
        withdrawalEnteredPromiseResolve?.()
        await new Promise<void>((resolveWait) => {
          withdrawalGateRelease = resolveWait
          setTimeout(resolveWait, 5_000)
        })
        return { kind: 'text', text: 'SHOULD_BE_SUPPRESSED_AFTER_WITHDRAWAL' }
      }

      return { kind: 'text', text: `VERIFIED_FALLBACK:${req.model}` }
    }, async () => {
      // Prove personal credentials are blocked inside the real llm/stream execution scope (same async context as model provider)!
      if (activeCtxRef !== undefined) {
        try {
          await activeCtxRef.credentials.resolve(credentialRef('PERSONAL_GITHUB_TOKEN'))
        } catch (error) {
          if (error instanceof CredentialAccessDeniedError && error.code === 'PERSONAL_CREDENTIAL_BLOCKED') {
            personalCredDeniedInsideExecution = true
          }
        }
      }
    })

    let resident = await mountRealResident({
      root,
      tenantId,
      cert,
      registerPath,
      adapter: loopback.adapter,
      kbWorker,
    })
    activeCtxRef = resident.ctx
    cleanups.push(() => resident.close())

    // Enroll Alice (host admin), Bob (proj-alpha member), Carol (proj-alpha manager), Dave (proj-beta only).
    const aliceKeys = generateDeviceKeyPair()
    const begin = await resident.client.beginFirstAdminEnrollment({
      memberId: 'alice',
      deviceLabel: 'Alice Admin',
      publicKeyPem: aliceKeys.publicKeyPem,
    })
    await resident.ctx.get('imCloudDeployment')!.verifySshChallenge({
      tenantId,
      challengeId: begin.challengeId,
      nonce: begin.nonce,
      memberId: 'alice',
      deviceId: begin.deviceId,
      publicKeyFingerprint: aliceKeys.publicKeyFingerprint,
      verifiedSshPrincipal: 'alice@host',
      sshKeyKind: 'admin_personal',
    })
    const aliceSess = await resident.client.completeFirstAdminEnrollment({
      enrollmentId: begin.enrollmentId,
      challengeId: begin.challengeId,
      signatureBase64: signDeviceProof(aliceKeys.privateKeyPem, begin.proofChallenge),
    })
    const adminToken = aliceSess.adminSession.sessionToken

    const enrollMember = async (memberId: string, displayName: string, authorizedProjects: readonly string[]) => {
      const inv = await resident.client.createInvitation(adminToken, {
        intendedMemberId: memberId,
        intendedDisplayName: displayName,
        authorizedProjects,
      })
      const keys = generateDeviceKeyPair()
      const claim = await resident.client.claimInvitation({ inviteCode: inv.inviteCode, publicKeyPem: keys.publicKeyPem })
      await resident.client.confirmMemberEnrollment(adminToken, {
        enrollmentId: claim.enrollmentId,
        verificationCode: claim.verificationCode,
      })
      return resident.client.completeMemberEnrollment({
        enrollmentId: claim.enrollmentId,
        signatureBase64: signDeviceProof(keys.privateKeyPem, claim.proofChallenge),
      })
    }

    const bob = await enrollMember('bob', 'Bob Member', ['proj-alpha'])
    const carol = await enrollMember('carol', 'Carol Manager', ['proj-alpha'])
    const dave = await enrollMember('dave', 'Dave Excluded', ['proj-beta'])
    await resident.client.setProjectManager(adminToken, { projectCode: 'proj-alpha', memberId: 'carol', status: 'active' })

    // Seed real Plan card + Vault asset in proj-alpha.
    await resident.client.mutateProjectPlan(bob.deviceToken, {
      projectCode: 'proj-alpha',
      expectedRevision: 0,
      operationId: 'seed-plan-1',
      operations: [{ kind: 'add_item', itemId: 'card-1', title: 'Audit orchard yield', status: 'in_progress' }],
    })
    const ledgerBytes = Buffer.from('ORCHARD_TOKEN_8421', 'utf8')
    const ledgerSha = createHash('sha256').update(ledgerBytes).digest('hex')
    const up = await resident.client.beginProjectAssetUpload(bob.deviceToken, {
      projectCode: 'proj-alpha',
      relativePath: 'materials/ledger.md',
      mediaType: 'text/markdown',
      expectedByteLength: ledgerBytes.length,
      expectedSha256: ledgerSha,
      expectedBaseDigest: null,
    })
    await resident.client.uploadProjectAssetChunk(bob.deviceToken, {
      projectCode: 'proj-alpha',
      uploadId: up.uploadId,
      offset: 0,
      dataBase64: ledgerBytes.toString('base64'),
    })
    await resident.client.commitProjectAssetUpload(bob.deviceToken, {
      projectCode: 'proj-alpha',
      uploadId: up.uploadId,
      expectedBaseDigest: null,
      operationId: 'seed-asset-1',
    })

    const inventory = createLinuxCapabilityInventory({
      tenantId,
      installedTools: [
        ...PRIVATE_PILOT_TOOLS,
        ...TEAM_LEAD_PILOT_TOOLS,
        ...TEAM_SEAT_PILOT_TOOLS,
        ...PROJECT_MATERIAL_TOOLS,
        PROJECT_PLAN_QUERY_TOOL,
        PROJECT_PLAN_MUTATE_TOOL,
        PROJECT_KB_RETRIEVE_TOOL,
        PROJECT_KB_READ_TOOL,
        PROJECT_ASSET_PULL_TOOL,
        PROJECT_ASSET_PUSH_TOOL,
      ],
      supportedStandingTeams: ['document', 'case', 'comms'],
      availableModelRoutes: [ROUTE_A, ROUTE_B],
      provisionedModelCredentialRefs: ['DEEPSEEK_PROD_KEY'],
      authorizedProjects: ['proj-alpha', 'proj-beta'],
      manifestVersions: V6_CLOUD_RELEASE_MANIFEST_VERSIONS,
      projectsQualified: true,
    })

    const publishEmployee = async (empId: string, revNum: number, subId: string) => {
      const ws = join(root, `ws-${subId}`)
      await mkdir(ws, { recursive: true })
      await writeFile(join(ws, 'guidelines.md'), `# ${empId} r${revNum}\n`, 'utf8')
      const derived = await deriveCloudReleaseFromLocalAuthoring({
        source: {
          kind: 'employee',
          profile: {
            id: empId,
            name: `${empId} v${revNum}`,
            responsibility: 'Execute project tasks',
            defaultModel: revNum === 1 ? ROUTE_A : ROUTE_B,
            capabilities: { allowedTools: [...PRIVATE_PILOT_TOOLS] },
            revision: revNum,
          },
        },
        workspaceDir: ws,
        selectedRelativePaths: ['guidelines.md'],
        guidelinesFile: 'guidelines.md',
        tenantId,
        projectCode: 'proj-alpha',
        defaultModelRoute: revNum === 1 ? ROUTE_A : ROUTE_B,
        defaultModelCredentialRef: 'DEEPSEEK_PROD_KEY',
        inventory,
        projectGrants: {
          private: { planQuery: true, planMutate: true, kbRetrieve: true, kbRead: true, assetPull: true, assetPush: true },
          group: { planQuery: false, planMutate: false, kbRetrieve: false, kbRead: false, assetPull: false, assetPush: false },
        },
      })
      const sub = await resident.client.submitPublicationRequest(bob.deviceToken, {
        submissionRequestId: subId,
        manifest: derived.manifest,
        files: derived.files,
        audienceScope: 'project_members',
        includeProjectDetails: true,
      })
      const app = await resident.client.decidePublicationRequest(adminToken, {
        requestId: sub.request.requestId,
        decision: 'approve',
        expectedCandidateRevisionId: sub.request.candidateRevisionId,
        expectedManifestDigest: sub.request.manifestDigest,
        expectedAudienceDigest: sub.request.requestedAudienceDigest,
        expectedAudienceScope: 'project_members',
        autoActivate: true,
        includeProjectDetails: true,
      })
      return app.revision!.revisionId
    }

    const empR1 = await publishEmployee('emp-alpha', 1, 'sub-emp-r1')

    // 1. REAL single-employee execution with REAL tool calls + verifiable answer + excluded member rejection!
    const empRun = await resident.client.submitProjectAssignment(bob.deviceToken, {
      projectCode: 'proj-alpha',
      assignmentId: 'assign-emp-1',
      planItemId: 'card-1',
      targetKind: 'employee',
      targetId: 'emp-alpha',
      prompt: 'EXEC_EMP_TOOLS Read materials/ledger.md and mark card-1 review',
      pinnedAssetDigests: [ledgerSha],
    })
    expect(empRun.idempotentReplay).toBe(false)
    expect(['admitted', 'running', 'completed']).toContain(empRun.assignment.status)
    const empSettled = await waitForAssignmentSettled(
      resident.client,
      bob.deviceToken,
      'proj-alpha',
      'assign-emp-1',
      empRun.assignment,
    )
    expect(empSettled.status, JSON.stringify({
      errorCode: empSettled.errorCode,
      errorMessage: empSettled.errorMessage,
    })).toBe('completed')
    expect(empSettled.pinnedRevisionId).toBe(empR1)
    expect(empSettled.resultSummary).toBe('VERIFIED_EMP_ANSWER:ORCHARD_TOKEN_8421:KB_OK:PLAN_REV_2')
    expect(empSettled.sessionId).toBeTruthy()
    expect(empSettled.executedTools).toEqual(
      expect.arrayContaining([
        PROJECT_PLAN_QUERY_TOOL,
        PROJECT_ASSET_PULL_TOOL,
        PROJECT_KB_RETRIEVE_TOOL,
        PROJECT_ASSET_PUSH_TOOL,
        PROJECT_PLAN_MUTATE_TOOL,
      ]),
    )
    expect(personalCredDeniedInsideExecution).toBe(true)

    // Verify pushed asset genuinely landed in the Vault and that project_asset_push has NO disclosureJson parameter!
    const vaultAssets = await resident.client.listProjectAssets(carol.deviceToken, { projectCode: 'proj-alpha' })
    expect(vaultAssets.some(a => a.relativePath === 'reports/emp-out.md')).toBe(true)
    const pushToolDef = resident.ctx.tools.get(PROJECT_ASSET_PUSH_TOOL)
    expect(pushToolDef).toBeDefined()
    expect('disclosureJson' in (pushToolDef?.parameters ?? {})).toBe(false)

    // Verify Plan card was genuinely mutated by the employee's project_plan_mutate tool!
    const planAfterEmp = await resident.client.queryProjectPlan(carol.deviceToken, { projectCode: 'proj-alpha' })
    expect(planAfterEmp.items.find(i => i.itemId === 'card-1')?.status).toBe('review')
    // Private task metadata stays hidden from Carol!
    expect(planAfterEmp.items.find(i => i.itemId === 'card-1')?.privateTaskId).toBeNull()

    // Excluded member Dave cannot submit or read Bob's assignment!
    await expect(resident.client.submitProjectAssignment(dave.deviceToken, {
      projectCode: 'proj-alpha',
      assignmentId: 'assign-dave-denied',
      targetKind: 'employee',
      targetId: 'emp-alpha',
      prompt: 'Unauthorized attempt',
    })).rejects.toMatchObject({ statusCode: 403 })
    await expect(resident.client.getProjectAssignment(carol.deviceToken, {
      projectCode: 'proj-alpha',
      assignmentId: 'assign-emp-1',
    })).rejects.toMatchObject({ statusCode: 403 })

    // 2. REAL standing-team execution for ALL THREE templates (`document`, `case`, `comms`) via real TeamService!
    for (const template of ['document', 'case', 'comms'] as const) {
      const ws = join(root, `ws-team-${template}`)
      await mkdir(ws, { recursive: true })
      await writeFile(join(ws, 'guidelines.md'), `# ${template} guidelines\n`, 'utf8')
      const seats = standingTeamSeats(template)
      const derivedTeam = await deriveCloudReleaseFromLocalAuthoring({
        source: {
          kind: 'standing_team',
          team: {
            id: template,
            name: `${template}-squad`,
            coordinatorProfileId: `${template}-lead`,
            templateOrigin: template,
            revision: 1,
          },
          seats: [
            {
              id: `seat-${template}-lead`,
              teamId: template,
              profileId: `${template}-lead`,
              role: 'coordinator',
              name: 'Lead',
              duty: 'Coordinate',
              routeMode: 'fixed',
              modelOverride: ROUTE_B,
            },
            ...seats.map((seatName, idx) => ({
              id: `seat-${template}-${seatName}`,
              teamId: template,
              profileId: `${template}-seat`,
              role: 'teammate' as const,
              name: seatName,
              duty: `Role ${seatName}`,
              routeMode: 'fixed' as const,
              modelOverride: idx % 2 === 0 ? ROUTE_A : ROUTE_B,
            })),
          ],
          profiles: [
            {
              id: `${template}-lead`,
              name: `${template} Lead`,
              responsibility: 'Lead squad',
              defaultModel: ROUTE_B,
              capabilities: { allowedTools: [...TEAM_LEAD_PILOT_TOOLS] },
              revision: 1,
            },
            {
              id: `${template}-seat`,
              name: `${template} Seat`,
              responsibility: 'Seat work',
              defaultModel: ROUTE_A,
              capabilities: { allowedTools: [...TEAM_SEAT_PILOT_TOOLS] },
              revision: 1,
            },
          ],
        },
        workspaceDir: ws,
        selectedRelativePaths: ['guidelines.md'],
        guidelinesFile: 'guidelines.md',
        tenantId,
        projectCode: 'proj-alpha',
        defaultModelRoute: ROUTE_A,
        defaultModelCredentialRef: 'DEEPSEEK_PROD_KEY',
        inventory,
        projectGrants: {
          private: { planQuery: true, planMutate: false, kbRetrieve: true, kbRead: true, assetPull: true, assetPush: false },
          group: { planQuery: false, planMutate: false, kbRetrieve: false, kbRead: false, assetPull: false, assetPush: false },
        },
      })
      const subTeam = await resident.client.submitPublicationRequest(bob.deviceToken, {
        submissionRequestId: `sub-team-${template}`,
        manifest: derivedTeam.manifest,
        files: derivedTeam.files,
        audienceScope: 'project_members',
        includeProjectDetails: true,
      })
      await resident.client.decidePublicationRequest(adminToken, {
        requestId: subTeam.request.requestId,
        decision: 'approve',
        expectedCandidateRevisionId: subTeam.request.candidateRevisionId,
        expectedManifestDigest: subTeam.request.manifestDigest,
        expectedAudienceDigest: subTeam.request.requestedAudienceDigest,
        expectedAudienceScope: 'project_members',
        autoActivate: true,
        includeProjectDetails: true,
      })

      const teamRun = await resident.client.submitProjectAssignment(bob.deviceToken, {
        projectCode: 'proj-alpha',
        assignmentId: `assign-team-${template}-1`,
        targetKind: 'standing_team',
        targetId: template,
        standingTeamTemplate: template,
        prompt: `EXEC_TEAM_${template} Inspect plan and roster`,
      })
      expect(['admitted', 'running', 'completed']).toContain(teamRun.assignment.status)
      const teamSettled = await waitForAssignmentSettled(
        resident.client,
        bob.deviceToken,
        'proj-alpha',
        `assign-team-${template}-1`,
        teamRun.assignment,
      )
      expect(teamSettled.status).toBe('completed')
      expect(teamSettled.standingTeamTemplate).toBe(template)
      expect(teamSettled.pinnedSeats).toHaveLength(5)
      expect(teamSettled.resultSummary).toBe(
        `VERIFIED_TEAM_${template.toUpperCase()}:MODEL=${ROUTE_B.model}:SEATS_VISIBLE=4`,
      )
      expect(teamSettled.executedTools).toEqual(
        expect.arrayContaining([PROJECT_PLAN_QUERY_TOOL, 'list_agents']),
      )
    }

    // 3. Supersession + concurrent retries -> timely durable receipts & ZERO duplicate model executions!
    const empR2 = await publishEmployee('emp-alpha', 2, 'sub-emp-r2')
    const callsBeforeReplay = loopback.recordedCalls.length
    const replayR1 = await resident.client.submitProjectAssignment(bob.deviceToken, {
      projectCode: 'proj-alpha',
      assignmentId: 'assign-emp-1',
      planItemId: 'card-1',
      targetKind: 'employee',
      targetId: 'emp-alpha',
      prompt: 'EXEC_EMP_TOOLS Read materials/ledger.md and mark card-1 review',
      pinnedAssetDigests: [ledgerSha],
    })
    expect(replayR1.idempotentReplay).toBe(true)
    expect(replayR1.assignment.pinnedRevisionId).toBe(empR1)
    expect(replayR1.assignment.status).toBe('completed')
    expect(loopback.recordedCalls.length).toBe(callsBeforeReplay)

    // 3 concurrent identical retries on empR2 receive immediate durable receipts and execute the model EXACTLY ONCE!
    const concPayload = {
      projectCode: 'proj-alpha',
      assignmentId: 'assign-conc-1',
      targetKind: 'employee' as const,
      targetId: 'emp-alpha',
      prompt: 'CONCURRENT_DEDUPE_TEST run once on r2',
    }
    const [c1, c2, c3] = await Promise.all([
      resident.client.submitProjectAssignment(bob.deviceToken, concPayload),
      resident.client.submitProjectAssignment(bob.deviceToken, concPayload),
      resident.client.submitProjectAssignment(bob.deviceToken, concPayload),
    ])
    const replayFlags = [c1.idempotentReplay, c2.idempotentReplay, c3.idempotentReplay]
    expect(replayFlags.filter(flag => !flag)).toHaveLength(1)
    expect(replayFlags.filter(flag => flag)).toHaveLength(2)
    expect(new Set([c1.assignment.taskId, c2.assignment.taskId, c3.assignment.taskId]).size).toBe(1)
    concurrentGateRelease?.()
    const concSettled = await waitForAssignmentSettled(
      resident.client,
      bob.deviceToken,
      'proj-alpha',
      'assign-conc-1',
      c1.assignment,
    )
    expect(concurrentEnteredCount).toBe(1)
    expect(concSettled.status).toBe('completed')
    expect(concSettled.pinnedRevisionId).toBe(empR2)
    expect(concSettled.resultSummary).toBe(`CONCURRENT_SINGLE_ANSWER_${ROUTE_B.model}`)

    // 3b. Slow assignment exceeding a tight client HTTP timeout (800ms) returns immediate receipt for primary & retry,
    //     continues running on Linux after client disconnect, settles once, and rejects destructive late cancel!
    const tightClient = new RemoteResidentAdminClient({
      endpointUrl: resident.endpointUrl,
      caCertPem: cert.caPem,
      serverCertSha256: cert.sha256,
      timeoutMs: 800,
    })
    const slowPayload = {
      projectCode: 'proj-alpha',
      assignmentId: 'assign-slow-receipt-1',
      targetKind: 'employee' as const,
      targetId: 'emp-alpha',
      prompt: 'SLOW_RECEIPT_TEST exceeds 800ms client timeout',
    }
    const slowStart = Date.now()
    const slowPrimary = await tightClient.submitProjectAssignment(bob.deviceToken, slowPayload)
    expect(Date.now() - slowStart).toBeLessThan(600)
    expect(slowPrimary.idempotentReplay).toBe(false)
    expect(slowPrimary.assignment.status).toBe('running')
    await slowReceiptEntered
    const slowRetryStart = Date.now()
    const slowInFlightRetry = await tightClient.submitProjectAssignment(bob.deviceToken, slowPayload)
    expect(Date.now() - slowRetryStart).toBeLessThan(600)
    expect(slowInFlightRetry.idempotentReplay).toBe(true)
    expect(slowInFlightRetry.assignment.taskId).toBe(slowPrimary.assignment.taskId)
    expect(slowInFlightRetry.assignment.status).toBe('running')
    // Simulate Desktop reconnect via a brand-new client instance while the task finishes on Linux.
    const reconnectedClient = new RemoteResidentAdminClient({
      endpointUrl: resident.endpointUrl,
      caCertPem: cert.caPem,
      serverCertSha256: cert.sha256,
      timeoutMs: 800,
    })
    const midStatus = await reconnectedClient.getProjectAssignment(bob.deviceToken, {
      projectCode: 'proj-alpha',
      assignmentId: 'assign-slow-receipt-1',
    })
    expect(midStatus.status).toBe('running')
    slowReceiptGateRelease?.()
    const slowSettled = await waitForAssignmentSettled(
      reconnectedClient,
      bob.deviceToken,
      'proj-alpha',
      'assign-slow-receipt-1',
      midStatus,
    )
    expect(slowSettled.status).toBe('completed')
    expect(slowSettled.resultSummary).toBe('SLOW_RECEIPT_COMPLETED')
    expect(slowReceiptEnteredCount).toBe(1)
    const slowSettledReplay = await reconnectedClient.submitProjectAssignment(bob.deviceToken, slowPayload)
    expect(slowSettledReplay.idempotentReplay).toBe(true)
    expect(slowSettledReplay.assignment.taskId).toBe(slowPrimary.assignment.taskId)
    expect(slowSettledReplay.assignment.status).toBe('completed')
    expect(slowReceiptEnteredCount).toBe(1)
    // Late cancel on already-completed assignment preserves completed result.
    const lateCancel = await reconnectedClient.cancelProjectAssignment(bob.deviceToken, {
      projectCode: 'proj-alpha',
      assignmentId: 'assign-slow-receipt-1',
      reason: 'Late cancel after completion',
    })
    expect(lateCancel.status).toBe('completed')
    expect(lateCancel.resultSummary).toBe('SLOW_RECEIPT_COMPLETED')

    // Active cancel on a running assignment aborts execution and persists cancelled status.
    const cancelRun = await resident.client.submitProjectAssignment(bob.deviceToken, {
      projectCode: 'proj-alpha',
      assignmentId: 'assign-cancel-mid-1',
      targetKind: 'employee',
      targetId: 'emp-alpha',
      prompt: 'CANCEL_MID_RUN hold until owner cancels',
    })
    expect(cancelRun.assignment.status).toBe('running')
    await cancelMidRunEntered
    const cancelled = await resident.client.cancelProjectAssignment(bob.deviceToken, {
      projectCode: 'proj-alpha',
      assignmentId: 'assign-cancel-mid-1',
      reason: 'Owner stopped long task',
    })
    cancelMidRunGateRelease?.()
    expect(cancelled.status).toBe('cancelled')
    expect(cancelled.resultSummary).toBeNull()
    const afterCancelRead = await resident.client.getProjectAssignment(bob.deviceToken, {
      projectCode: 'proj-alpha',
      assignmentId: 'assign-cancel-mid-1',
    })
    expect(afterCancelRead.status).toBe('cancelled')
    expect(afterCancelRead.resultSummary).toBeNull()

    // 4. Live withdrawal mid-execution immediately aborts and suppresses result!
    const withdrawSubmitted = await resident.client.submitProjectAssignment(bob.deviceToken, {
      projectCode: 'proj-alpha',
      assignmentId: 'assign-withdraw-mid-1',
      targetKind: 'employee',
      targetId: 'emp-alpha',
      prompt: 'WITHDRAWAL_MID_RUN long task',
    })
    expect(withdrawSubmitted.assignment.status).toBe('running')
    await withdrawalEntered
    await resident.client.withdrawProjectTarget(carol.deviceToken, {
      projectCode: 'proj-alpha',
      publishedTargetId: 'emp-alpha',
      reason: 'Withdraw target mid-run',
    })
    withdrawalGateRelease?.()
    // After withdrawal, owner read is rejected 403 and persisted record is suppressed with null summary!
    await expect(resident.client.getProjectAssignment(bob.deviceToken, {
      projectCode: 'proj-alpha',
      assignmentId: 'assign-withdraw-mid-1',
    })).rejects.toMatchObject({ statusCode: 403, code: 'TARGET_WITHDRAWN' })
    const deadlineWithdraw = Date.now() + 3_000
    let persistedWithdraw = resident.ctx.get('imCloudProjectWorkspace')!.findAssignmentByTaskId(withdrawSubmitted.assignment.taskId)
    while (persistedWithdraw?.status === 'running' && Date.now() < deadlineWithdraw) {
      await new Promise(resolveWait => setTimeout(resolveWait, 25))
      persistedWithdraw = resident.ctx.get('imCloudProjectWorkspace')!.findAssignmentByTaskId(withdrawSubmitted.assignment.taskId)
    }
    expect(persistedWithdraw?.status).toBe('suppressed')
    expect(persistedWithdraw?.resultSummary).toBeNull()

    // New assignment after withdrawal is immediately rejected!
    await expect(resident.client.submitProjectAssignment(bob.deviceToken, {
      projectCode: 'proj-alpha',
      assignmentId: 'assign-after-withdraw',
      targetKind: 'employee',
      targetId: 'emp-alpha',
      prompt: 'Should fail',
    })).rejects.toMatchObject({ statusCode: 403, code: 'TARGET_WITHDRAWN' })

    // 5. Crash recovery on restart: an assignment left `'running'` whose durable receipt already completed
    //    reconciles cleanly to `'completed'` with ZERO duplicate LLM calls!
    const completedAssignment = await resident.client.getProjectAssignment(bob.deviceToken, {
      projectCode: 'proj-alpha',
      assignmentId: 'assign-team-document-1',
    })
    expect(completedAssignment.status).toBe('completed')

    const callsBeforeRestart = loopback.recordedCalls.length
    const sqlitePath = join(resident.stateDir, 'tenant-runtime.sqlite')
    await resident.close()
    // Simulate crash right after durable receipt settled, before project_assignments wrote 'completed'.
    const db = new DatabaseSync(sqlitePath)
    try {
      const crashedRow = JSON.stringify({
        ...completedAssignment,
        status: 'running',
        resultSummary: null,
        completedAt: null,
      })
      db.prepare(
        'UPDATE "u_im_cloud_project_workspace_project_assignments" SET value = ? WHERE key = ?',
      ).run(crashedRow, 'proj-alpha:assign-team-document-1')
    } finally {
      db.close()
    }
    resident = await mountRealResident({
      root,
      tenantId,
      cert,
      registerPath,
      adapter: loopback.adapter,
      kbWorker,
    })
    activeCtxRef = resident.ctx

    const recovered = await resident.client.getProjectAssignment(bob.deviceToken, {
      projectCode: 'proj-alpha',
      assignmentId: 'assign-team-document-1',
    })
    expect(recovered.status).toBe('completed')
    expect(recovered.resultSummary).toBe(completedAssignment.resultSummary)
    expect(loopback.recordedCalls.length).toBe(callsBeforeRestart)

    // 5b. Pre-prompt crash recovery (`pending_admission` + `admitted`/`not_started`) automatically launches
    //     on cold resident startup WITHOUT any client retry, while withdrawn tasks stay suppressed and
    //     mid-turn interrupted tasks mark `INTERRUPTED_IN_FLIGHT` with ZERO duplicate executions!
    await publishEmployee('emp-recover', 1, 'sub-emp-recover-1')
    await publishEmployee('emp-recover-withdrawn', 1, 'sub-emp-recover-withdrawn-1')
    const bobDevice = resident.ctx.get('imCloudDeployment')!.authenticateDeviceToken(bob.deviceToken)
    const pwsBeforeCrash = resident.ctx.get('imCloudProjectWorkspace')!
    await expect(pwsBeforeCrash.submitProjectAssignment(
      bobDevice,
      {
        projectCode: 'proj-alpha',
        assignmentId: 'assign-crash-pending-1',
        targetKind: 'employee',
        targetId: 'emp-recover',
        prompt: 'PRE_PROMPT_CRASH_PENDING_1 recover pending_admission automatically',
      },
      { onAfterPendingBeforeAdmit: () => { throw new Error('CRASH_PENDING_BEFORE_ADMIT') } },
    )).rejects.toThrow('CRASH_PENDING_BEFORE_ADMIT')

    await expect(pwsBeforeCrash.submitProjectAssignment(
      bobDevice,
      {
        projectCode: 'proj-alpha',
        assignmentId: 'assign-crash-admitted-1',
        targetKind: 'employee',
        targetId: 'emp-recover',
        prompt: 'PRE_PROMPT_CRASH_ADMITTED_1 recover admitted not_started automatically',
      },
      { onAfterPendingBeforeAdmit: () => { throw new Error('CRASH_ADMITTED_BEFORE_LAUNCH') } },
    )).rejects.toThrow('CRASH_ADMITTED_BEFORE_LAUNCH')

    await expect(pwsBeforeCrash.submitProjectAssignment(
      bobDevice,
      {
        projectCode: 'proj-alpha',
        assignmentId: 'assign-crash-withdrawn-1',
        targetKind: 'employee',
        targetId: 'emp-recover-withdrawn',
        prompt: 'PRE_PROMPT_CRASH_WITHDRAWN_1 must stay suppressed after withdrawal',
      },
      { onAfterPendingBeforeAdmit: () => { throw new Error('CRASH_WITHDRAWN_BEFORE_ADMIT') } },
    )).rejects.toThrow('CRASH_WITHDRAWN_BEFORE_ADMIT')
    const withdrawnPendingRec = resident.client.getProjectAssignment(bob.deviceToken, {
      projectCode: 'proj-alpha',
      assignmentId: 'assign-crash-withdrawn-1',
    })
    const withdrawnTaskId = (await withdrawnPendingRec).taskId
    await resident.client.withdrawProjectTarget(carol.deviceToken, {
      projectCode: 'proj-alpha',
      publishedTargetId: 'emp-recover-withdrawn',
      reason: 'Withdraw before restart',
    })

    // Start a live mid-turn assignment so the user prompt IS durably logged before crash.
    const interruptedSubmitted = await resident.client.submitProjectAssignment(bob.deviceToken, {
      projectCode: 'proj-alpha',
      assignmentId: 'assign-crash-interrupted-1',
      targetKind: 'employee',
      targetId: 'emp-recover',
      prompt: 'CRASH_MID_TURN_INTERRUPTED do not replay after prompt logged',
    })
    expect(interruptedSubmitted.assignment.status).toBe('running')
    await midTurnCrashEntered
    expect(recoveryPromptCounts.interrupted).toBe(1)

    // Snapshot & abruptly stop resident while interrupted task is mid-turn and admitted row is pre-prompt.
    await resident.close()
    midTurnCrashGateRelease?.()
    const dbCrash = new DatabaseSync(sqlitePath)
    try {
      const admittedRowRaw = dbCrash.prepare(
        'SELECT value FROM "u_im_cloud_project_workspace_project_assignments" WHERE key = ?',
      ).get('proj-alpha:assign-crash-admitted-1') as { value: string }
      const admittedObj = JSON.parse(admittedRowRaw.value) as CloudProjectAssignmentRecord
      dbCrash.prepare(
        'UPDATE "u_im_cloud_project_workspace_project_assignments" SET value = ? WHERE key = ?',
      ).run(
        JSON.stringify({ ...admittedObj, status: 'admitted', admittedAt: new Date().toISOString() }),
        'proj-alpha:assign-crash-admitted-1',
      )
      // Simulate a hard crash after prompt dispatch before receipt settlement by removing the receipt row
      // while leaving the prompt durably logged in JSONL and the assignment row in 'running'.
      const intRowRaw = dbCrash.prepare(
        'SELECT value FROM "u_im_cloud_project_workspace_project_assignments" WHERE key = ?',
      ).get('proj-alpha:assign-crash-interrupted-1') as { value: string }
      const intObj = JSON.parse(intRowRaw.value) as CloudProjectAssignmentRecord
      dbCrash.prepare(
        'UPDATE "u_im_cloud_project_workspace_project_assignments" SET value = ? WHERE key = ?',
      ).run(
        JSON.stringify({ ...intObj, status: 'running', resultSummary: null, errorCode: null, errorMessage: null }),
        'proj-alpha:assign-crash-interrupted-1',
      )
      dbCrash.prepare(
        'DELETE FROM "u_im_tenant_receipt_receipts" WHERE key LIKE ?',
      ).run('%assign-crash-interrupted-1%')
    } finally {
      dbCrash.close()
    }

    // Cold restart with ZERO client retries! Startup reconciliation must auto-launch both pre-prompt tasks once.
    resident = await mountRealResident({
      root,
      tenantId,
      cert,
      registerPath,
      adapter: loopback.adapter,
      kbWorker,
    })
    activeCtxRef = resident.ctx

    const pendingRecoveredInitial = await resident.client.getProjectAssignment(bob.deviceToken, {
      projectCode: 'proj-alpha',
      assignmentId: 'assign-crash-pending-1',
    })
    const pendingRecovered = await waitForAssignmentSettled(
      resident.client,
      bob.deviceToken,
      'proj-alpha',
      'assign-crash-pending-1',
      pendingRecoveredInitial,
    )
    expect(pendingRecovered.status).toBe('completed')
    expect(pendingRecovered.resultSummary).toBe('RECOVERED_PRE_PROMPT_PENDING_1')
    expect(recoveryPromptCounts.pending).toBe(1)

    const admittedRecoveredInitial = await resident.client.getProjectAssignment(bob.deviceToken, {
      projectCode: 'proj-alpha',
      assignmentId: 'assign-crash-admitted-1',
    })
    const admittedRecovered = await waitForAssignmentSettled(
      resident.client,
      bob.deviceToken,
      'proj-alpha',
      'assign-crash-admitted-1',
      admittedRecoveredInitial,
    )
    expect(admittedRecovered.status).toBe('completed')
    expect(admittedRecovered.resultSummary).toBe('RECOVERED_PRE_PROMPT_ADMITTED_1')
    expect(recoveryPromptCounts.admitted).toBe(1)

    // Withdrawn task was suppressed on boot with ZERO model calls and stays forbidden on read.
    await expect(resident.client.getProjectAssignment(bob.deviceToken, {
      projectCode: 'proj-alpha',
      assignmentId: 'assign-crash-withdrawn-1',
    })).rejects.toMatchObject({ statusCode: 403, code: 'TARGET_WITHDRAWN' })
    const suppressedAfterBoot = resident.ctx.get('imCloudProjectWorkspace')!.findAssignmentByTaskId(withdrawnTaskId)
    expect(suppressedAfterBoot?.status).toBe('suppressed')
    expect(suppressedAfterBoot?.resultSummary).toBeNull()
    expect(recoveryPromptCounts.withdrawn).toBe(0)

    // Mid-turn interrupted task failed deterministically with ZERO post-restart duplicate model calls!
    const interruptedAfterBoot = await resident.client.getProjectAssignment(bob.deviceToken, {
      projectCode: 'proj-alpha',
      assignmentId: 'assign-crash-interrupted-1',
    })
    expect(interruptedAfterBoot.status).toBe('failed')
    expect(interruptedAfterBoot.errorCode).toBe('INTERRUPTED_IN_FLIGHT')
    expect(recoveryPromptCounts.interrupted).toBe(1)

    // Second reconciliation pass launches nothing extra.
    const secondPass = await resident.ctx.get('imCloudProjectWorkspace')!.reconcilePendingAssignments()
    expect(secondPass.launchedIds).toEqual([])
    expect(recoveryPromptCounts.pending).toBe(1)
    expect(recoveryPromptCounts.admitted).toBe(1)

    // 6. Missing LLM dependency fails clearly (never silently returning 'admitted')!
    await resident.close()
    resident = await mountRealResident({
      root,
      tenantId,
      cert,
      registerPath,
      adapter: null,
      kbWorker,
    })
    activeCtxRef = resident.ctx
    const noLlmResult = await resident.client.submitProjectAssignment(bob.deviceToken, {
      projectCode: 'proj-alpha',
      assignmentId: 'assign-no-llm-1',
      targetKind: 'standing_team',
      targetId: 'document',
      standingTeamTemplate: 'document',
      prompt: 'Should fail clearly without LLM',
    })
    const noLlmSettled = await waitForAssignmentSettled(
      resident.client,
      bob.deviceToken,
      'proj-alpha',
      'assign-no-llm-1',
      noLlmResult.assignment,
    )
    expect(noLlmSettled.status).toBe('failed')
    expect(noLlmSettled.errorCode).toBe('EXECUTION_RUNTIME_UNAVAILABLE')
    expect(noLlmSettled.resultSummary).toBeNull()
  }, 60_000)

  it('enforces ProjectKbWorker confinement non-fallback and filters unauthorized wiki citations, links, and neighbors', async () => {
    const root = await realpath(await mkdtemp('/tmp/p1kb-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const kbRoot = join(root, 'kb')
    const tmpDir = join(root, 'tmp')
    await mkdir(join(kbRoot, 'raw'), { recursive: true })
    await mkdir(tmpDir, { recursive: true })
    const allowedBytes = Buffer.from('APPROVED_LEDGER_CONTENT', 'utf8')
    const allowedDigest = createHash('sha256').update(allowedBytes).digest('hex')
    await writeFile(join(kbRoot, 'raw', 'approved.md'), allowedBytes)

    const sidecarPath = join(root, 'wiki-filter-sidecar.py')
    await writeFile(sidecarPath, `import json, sys
req = json.loads(sys.stdin.read() or "{}")
cmd = req.get("command")
if cmd == "passage-search":
    print(json.dumps({
        "ok": True,
        "items": [
            {
                "passageId": "p:ok",
                "path": "raw/approved.md",
                "text": "APPROVED_LEDGER_CONTENT",
                "verification": "source-verified",
                "sourceRevision": "sha256:${allowedDigest}",
                "score": 1.0,
            },
            {
                "passageId": "p:wiki-leaked-neighbor",
                "path": "wiki/overview.md",
                "text": "Summary citing approved source",
                "verification": "source-verified",
                "sourcePath": "raw/approved.md",
                "sourceRevision": "sha256:${allowedDigest}",
                "citations": [{"path": "raw/removed-secret.md"}],
                "score": 0.9,
            },
            {
                "passageId": "p:wiki-leaked-link",
                "path": "wiki/nav.md",
                "text": "See raw/unpinned.md for details",
                "verification": "source-verified",
                "sourcePath": "raw/approved.md",
                "sourceRevision": "sha256:${allowedDigest}",
                "neighbors": ["raw/unpinned.md"],
                "score": 0.8,
            },
        ],
    }))
else:
    print(json.dumps({"ok": True}))
`, 'utf8')
    const pythonBin = ['/usr/bin/python3', '/opt/homebrew/bin/python3'].find(p => existsSync(p))
    if (!pythonBin) throw new Error('Expected python3')

    const worker = new ProjectKbWorker({
      explicitPythonBin: pythonBin,
      explicitSidecarPath: sidecarPath,
      requireConfinement: false,
    })
    const filtered = await worker.retrieve({
      projectKbRoot: kbRoot,
      projectTmpDir: tmpDir,
      query: 'APPROVED',
      layer: 'all',
      activeSourceDigestsByRawPath: new Map([['raw/approved.md', allowedDigest]]),
      expectedKbRawDigestsByRawPath: new Map([['raw/approved.md', allowedDigest]]),
      removedSourcePaths: new Set(['raw/removed-secret.md']),
      pinnedAssetDigests: new Set([allowedDigest]),
    })
    expect(filtered.hits.map(h => h.passageId)).toEqual(['p:ok'])
    expect(filtered.deniedRemovedOrUnauthorizedCount).toBeGreaterThanOrEqual(1)
    expect(filtered.deniedUnverifiedCount + filtered.deniedRemovedOrUnauthorizedCount).toBe(2)

    // When requireConfinement is enabled without a valid Landlock wrapper, packaged mode MUST fail closed.
    const confinedWorker = new ProjectKbWorker({
      explicitPythonBin: pythonBin,
      explicitSidecarPath: sidecarPath,
      landlockRunPath: join(root, 'nonexistent-landlock-run'),
      requireConfinement: true,
    })
    if (process.platform === 'linux') {
      await expect(confinedWorker.retrieve({
        projectKbRoot: kbRoot,
        projectTmpDir: tmpDir,
        query: 'APPROVED',
        layer: 'raw',
        activeSourceDigestsByRawPath: new Map([['raw/approved.md', allowedDigest]]),
        expectedKbRawDigestsByRawPath: new Map([['raw/approved.md', allowedDigest]]),
        removedSourcePaths: new Set(),
      })).rejects.toBeInstanceOf(ProjectKbWorkerError)
    } else {
      const readiness = await confinedWorker.inspectReadiness(tmpDir)
      expect(readiness.landlockEnforced).toBe(false)
      expect(readiness.memoryLimitEnforced).toBe(false)
    }
  })
})
