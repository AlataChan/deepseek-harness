/**
 * Real cold-restart regression tests for durable Desktop collaboration restrictions,
 * delegated child inheritance, pre-approved shared credential preservation, private
 * history privacy, and persisted personal-taint + continuation-artifact disclosure history.
 */

import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import AgentDefaultModelConfig from '@deepseek-ai/dsh-agent-default-model'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentPresetRegistry from '@deepseek-ai/dsh-agent-preset-registry'
import SessionController from '@deepseek-ai/dsh-api-session-controller'
import SandboxedFileSystem from '@deepseek-ai/dsh-fs-sandbox'
import PermissionPresetService from '@deepseek-ai/dsh-permission-presets'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import {
  CredentialAccessDeniedError,
  credentialKey,
  credentialRef,
} from '@deepseek-ai/dsh-credentials'
import LocalCredentialProvider from '@deepseek-ai/dsh-credentials-local'
import {
  LlmAdapter,
  ToolCallId,
  createUserMessage,
  type LlmModelInfo,
  type LlmStreamChunk,
  type LlmStreamOptions,
} from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionQuerySqlite from '@deepseek-ai/dsh-session-query-sqlite'
import SessionTitleService from '@deepseek-ai/dsh-session-title'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageSqlite from '@deepseek-ai/dsh-storage-sqlite'
import SubagentManager from '@deepseek-ai/dsh-subagent'
import * as SubagentForkInProcess from '@deepseek-ai/dsh-subagent-fork-in-process'
import { defineTool } from '@deepseek-ai/dsh-tools'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import type { CloudProjectHubBridge } from '@deepseek-ai/dsh-experimental-project-workspace'
import DesktopProjectWorkspaceProvider from '../src/index.ts'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) await rm(dir, { recursive: true, force: true })
  }
})

class DeterministicReplyAdapter extends LlmAdapter {
  override async listModels(): Promise<LlmModelInfo[]> {
    return [{ id: 'mock-chat', name: 'Mock Chat', provider: 'mock' }]
  }

  override async *stream(_options: LlmStreamOptions): AsyncIterable<LlmStreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'Synthetic reply' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Synthetic reply' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

async function bootRealHost(dshHome: string, workspaceRoot: string): Promise<Context> {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(Loader)
  await ctx.plugin(Storage)
  await ctx.plugin(StorageSqlite, { path: join(dshHome, 'storage.sqlite') })
  await ctx.plugin(StorageDomain, { backend: 'sqlite', routes: {} })
  await ctx.plugin(JsonlSessionPersistence, { root: join(dshHome, 'sessions'), compression: 'none' })
  await ctx.plugin(SessionTitleService, { fallbackMaxWords: 8, fallbackMaxBytes: 80, maxTitleBytes: 120 })
  await ctx.plugin(WorkspaceRegistry)
  await ctx.plugin(ApprovalService, { policy: 'never' })
  await ctx.plugin(SandboxPolicyService, { mode: 'read-only', workspaceRoot })
  await ctx.plugin(SandboxedFileSystem, { cwd: workspaceRoot })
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
  await ctx.plugin(TypertRegistry)
  await ctx.plugin(SessionQuerySqlite, { path: ':memory:', openAt: 'never' })
  await ctx.plugin(LocalCredentialProvider, {
    path: join(dshHome, 'credentials', 'credentials.yaml'),
    watch: false,
  })
  await ctx.plugin(AgentDefaultModelConfig, { provider: 'mock', model: 'mock-chat' })
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(AgentPresetRegistry, { default: 'standard' })
  await ctx.agentPresets.register({ id: 'standard', name: 'Standard', plugins: [] })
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
  ctx.llm.registerAdapter(['mock'], new DeterministicReplyAdapter())
  await ctx.plugin(SubagentManager)
  await ctx.plugin(SubagentForkInProcess, { providerName: 'fork' })
  await ctx.plugin(SessionController, { nativeOpen: false })
  await ctx.plugin(DesktopProjectWorkspaceProvider, { projectsRoot: join(dshHome, 'projects') })
  return ctx
}

function toolResultText(result: { readonly content: readonly { readonly type: string; readonly text?: string }[] }): string {
  return result.content.map(block => (block.type === 'text' ? (block.text ?? '') : '')).join('')
}

describe('Desktop Project Workspace cold-restart collaboration & disclosure persistence', () => {
  it('persists collaboration restrictions across cold restart for root and delegated children while keeping private history private and confirmed shared refs usable', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-pw-cold-collab-')))
    tempDirs.push(root)
    const dshHome = join(root, 'dsh-home')
    const wsDir = join(root, 'workspace-alpha')
    await mkdir(join(dshHome, 'credentials'), { recursive: true })
    await mkdir(wsDir, { recursive: true })

    let workspaceId: string
    let collabSessionId: SessionId
    let untouchedSessionId: SessionId
    const childSessionId = SessionId('child-seat-cold-1')

    // === Boot 1: confirm shared refs, create private root + delegated child + untouched private control, transition ===
    let ctx = await bootRealHost(dshHome, wsDir)
    try {
      await ctx.credentials.set(credentialRef('PERSONAL_MAIL_TOKEN'), 'personal-secret-1')
      await ctx.credentials.set(credentialRef('ORG_SHARED_REF'), 'org-shared-secret-1')
      await ctx.credentials.modifyRecord(credentialKey('personal', 'gmail'), () => Promise.resolve({
        kind: 'api-key',
        key: 'personal-gmail-key',
      }))
      await ctx.credentials.modifyRecord(credentialKey('shared', 'org-key'), () => Promise.resolve({
        kind: 'api-key',
        key: 'shared-org-key',
      }))

      const ws = await ctx.workspaceRegistry.create(wsDir, 'Alpha Workspace')
      workspaceId = ws.id
      const initialBundle = await ctx.projectWorkspaces.getBundle(ws.id)
      await ctx.projectWorkspaces.confirmCredentialBinding({
        workspaceId: ws.id,
        kind: 'ref',
        identifier: 'ORG_SHARED_REF',
        label: 'Org Shared Ref',
      })
      await ctx.projectWorkspaces.confirmCredentialBinding({
        workspaceId: ws.id,
        kind: 'key',
        identifier: 'shared/org-key',
        label: 'Org Shared Key',
      })
      await ctx.projectWorkspaces.updateBundle({
        workspaceId: ws.id,
        expectedRevision: initialBundle.revision,
        credentialRefs: [
          { kind: 'ref', identifier: 'ORG_SHARED_REF', confirmLocalUser: true },
          { kind: 'key', identifier: 'shared/org-key', confirmLocalUser: true },
        ],
      })

      const signal = new AbortController().signal
      const createdCollab = await ctx.sessionController.create({ workspaceId: ws.id }, signal)
      collabSessionId = createdCollab.sessionId
      await ctx.desktopProjectWorkspace.submitComposer({
        workspaceId: ws.id,
        sessionId: collabSessionId,
        prompt: 'PRIVATE_SESSION_SECRET_NOTES',
        isPrivate: true,
      })
      await ctx.agents.get(collabSessionId)?.whenIdle()

      const createdUntouched = await ctx.sessionController.create({ workspaceId: ws.id }, signal)
      untouchedSessionId = createdUntouched.sessionId
      await ctx.desktopProjectWorkspace.submitComposer({
        workspaceId: ws.id,
        sessionId: untouchedSessionId,
        prompt: 'Untouched private control session',
        isPrivate: true,
      })
      await ctx.agents.get(untouchedSessionId)?.whenIdle()

      // Spawn a real delegated child session under collabSessionId.
      const childHandle = await ctx.agents.create({
        sessionId: childSessionId,
        agentOptions: { provider: 'mock', model: 'mock-chat' },
        meta: {
          cwd: wsDir,
          parentSession: collabSessionId,
          origin: 'subagent',
          delegationDepth: 1,
        },
      })
      childHandle.agent.followup(createUserMessage({
        content: [{ type: 'text', text: 'Child initial work' }],
        source: { kind: 'user' },
      }))
      await childHandle.agent.whenIdle()

      // Transition collabSessionId into cloud_project collaboration.
      const receipt = await ctx.desktopProjectWorkspace.transitionSessionToCollaboration({
        workspaceId: ws.id,
        sessionId: collabSessionId,
        targetMode: 'cloud_project',
        reason: 'User moved session to cloud collaboration',
      })
      expect(receipt).toMatchObject({
        workspaceId: ws.id,
        sessionId: collabSessionId,
        epoch: 2,
        transitionedToCollaboration: true,
        personalCredentialTainted: false,
      })

      // Private session contents/titles MUST remain excluded from shared projections.
      const overviewBefore = await ctx.desktopProjectWorkspace.getOverview({ workspaceId: ws.id })
      expect(overviewBefore.sharedSessions.some(s => s.sessionId === collabSessionId)).toBe(false)
      expect(overviewBefore.sessionCredentialStatuses?.[collabSessionId]).toMatchObject({
        mode: 'cloud_project',
        epoch: 2,
        transitionedToCollaboration: true,
      })

      await ctx.sessions.flush(ctx.sessions.get(collabSessionId)!)
      await ctx.sessions.flush(ctx.sessions.get(untouchedSessionId)!)
      await ctx.sessions.flush(childHandle.agent.session)
      await childHandle.dispose()
    } finally {
      await ctx.fiber.dispose()
    }

    // === Boot 2 (Cold Restart): resume sessions & delegated child and verify persisted enforcement ===
    ctx = await bootRealHost(dshHome, wsDir)
    try {
      const signal = new AbortController().signal
      const resumedCollab = await ctx.sessionController.create({ workspaceId, sessionId: collabSessionId }, signal)
      expect(resumedCollab.sessionId).toBe(collabSessionId)
      const resumedUntouched = await ctx.sessionController.create({ workspaceId, sessionId: untouchedSessionId }, signal)
      expect(resumedUntouched.sessionId).toBe(untouchedSessionId)

      const restoredCollab = await ctx.desktopProjectWorkspace.getSessionCredentialStatus({
        workspaceId,
        sessionId: collabSessionId,
      })
      expect(restoredCollab).toMatchObject({
        workspaceId,
        sessionId: collabSessionId,
        mode: 'cloud_project',
        epoch: 2,
        transitionedToCollaboration: true,
        personalCredentialTainted: false,
      })

      const restoredUntouched = await ctx.desktopProjectWorkspace.getSessionCredentialStatus({
        workspaceId,
        sessionId: untouchedSessionId,
      })
      expect(restoredUntouched).toMatchObject({
        workspaceId,
        sessionId: untouchedSessionId,
        mode: 'local_single_user',
        epoch: 1,
        transitionedToCollaboration: false,
      })

      // Child status resolves to the persisted transitioned root scope even before resuming the child agent.
      const restoredChildStatus = await ctx.desktopProjectWorkspace.getSessionCredentialStatus({
        workspaceId,
        sessionId: childSessionId,
      })
      expect(restoredChildStatus).toMatchObject({
        workspaceId,
        sessionId: collabSessionId,
        mode: 'cloud_project',
        epoch: 2,
        transitionedToCollaboration: true,
      })

      // Register a probe tool to verify live credential gate inside resumed root, resumed child, and untouched control.
      ctx.tools.register(defineTool({
        name: 'probe_credentials',
        description: 'Probe personal and confirmed shared credentials',
        parameters: {},
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        isConcurrencySafe: () => true,
        execute: async () => {
          const outcome = {
            personalRefBlocked: false,
            personalKeyReadBlocked: false,
            personalKeyModifyBlocked: false,
            sharedRefValue: '',
            sharedKeyPresent: false,
          }
          try {
            await ctx.credentials.resolve(credentialRef('PERSONAL_MAIL_TOKEN'))
          } catch (error) {
            if (error instanceof CredentialAccessDeniedError && error.code === 'COLLABORATION_TRANSITION_CANCELLED') {
              outcome.personalRefBlocked = true
            }
          }
          try {
            await ctx.credentials.readRecord(credentialKey('personal', 'gmail'))
          } catch (error) {
            if (error instanceof CredentialAccessDeniedError && error.code === 'COLLABORATION_TRANSITION_CANCELLED') {
              outcome.personalKeyReadBlocked = true
            }
          }
          try {
            await ctx.credentials.modifyRecord(credentialKey('personal', 'gmail'), () => Promise.resolve(undefined))
          } catch (error) {
            if (error instanceof CredentialAccessDeniedError && error.code === 'COLLABORATION_TRANSITION_CANCELLED') {
              outcome.personalKeyModifyBlocked = true
            }
          }
          const sharedRef = await ctx.credentials.resolve(credentialRef('ORG_SHARED_REF'))
          outcome.sharedRefValue = sharedRef?.value ?? ''
          const sharedKey = await ctx.credentials.readRecord(credentialKey('shared', 'org-key'))
          outcome.sharedKeyPresent = sharedKey !== undefined
          return JSON.stringify(outcome)
        },
      }))

      // 1. Resumed root session blocks personal credentials and allows pre-approved shared credentials.
      const rootAgent = ctx.agents.get(collabSessionId)!
      const rootProbe = await ctx.tools.execute({
        name: 'probe_credentials',
        arguments: {},
        callId: ToolCallId('call-root-after-restart'),
        agent: rootAgent,
        signal: new AbortController().signal,
      })
      expect(rootProbe.isError).not.toBe(true)
      expect(JSON.parse(toolResultText(rootProbe))).toEqual({
        personalRefBlocked: true,
        personalKeyReadBlocked: true,
        personalKeyModifyBlocked: true,
        sharedRefValue: 'org-shared-secret-1',
        sharedKeyPresent: true,
      })

      // 2. Resumed delegated child session ALSO enforces persisted collaboration restriction & shared refs!
      const resumedChild = await ctx.agents.resume({
        resumeSessionId: childSessionId,
        agentOptions: { provider: 'mock', model: 'mock-chat' },
      })
      const childProbe = await ctx.tools.execute({
        name: 'probe_credentials',
        arguments: {},
        callId: ToolCallId('call-child-after-restart'),
        agent: resumedChild.agent,
        signal: new AbortController().signal,
      })
      expect(childProbe.isError).not.toBe(true)
      expect(JSON.parse(toolResultText(childProbe))).toEqual({
        personalRefBlocked: true,
        personalKeyReadBlocked: true,
        personalKeyModifyBlocked: true,
        sharedRefValue: 'org-shared-secret-1',
        sharedKeyPresent: true,
      })
      await resumedChild.dispose()

      // 3. Untouched private control session STILL resolves personal credentials legitimately!
      const untouchedAgent = ctx.agents.get(untouchedSessionId)!
      const untouchedProbe = await ctx.tools.execute({
        name: 'probe_credentials',
        arguments: {},
        callId: ToolCallId('call-untouched-after-restart'),
        agent: untouchedAgent,
        signal: new AbortController().signal,
      })
      expect(untouchedProbe.isError).not.toBe(true)
      expect(JSON.parse(toolResultText(untouchedProbe))).toEqual({
        personalRefBlocked: false,
        personalKeyReadBlocked: false,
        personalKeyModifyBlocked: false,
        sharedRefValue: 'org-shared-secret-1',
        sharedKeyPresent: true,
      })

      // 4. Private session remains private across cold restart (never enters shared projections).
      const overviewAfter = await ctx.desktopProjectWorkspace.getOverview({ workspaceId })
      expect(overviewAfter.sharedSessions.some(s => s.sessionId === collabSessionId)).toBe(false)
      expect(overviewAfter.sessionCredentialStatuses?.[collabSessionId]).toMatchObject({
        mode: 'cloud_project',
        epoch: 2,
        transitionedToCollaboration: true,
      })
    } finally {
      await ctx.fiber.dispose()
    }
  }, 30_000)

  it('preserves personal-credential taint and downloaded continuation artifact disclosure history across cold restart', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-pw-cold-disclosure-')))
    tempDirs.push(root)
    const dshHome = join(root, 'dsh-home')
    const wsTaintedDir = join(root, 'ws-tainted')
    const wsContDir = join(root, 'ws-cont')
    await mkdir(join(dshHome, 'credentials'), { recursive: true })
    await mkdir(wsTaintedDir, { recursive: true })
    await mkdir(wsContDir, { recursive: true })
    const contFilePath = join(wsContDir, 'brief.md')
    const originalBody = '# Downloaded Cloud Brief\n'
    const originalDigest = createHash('sha256').update(originalBody).digest('hex')
    await writeFile(contFilePath, originalBody, 'utf8')

    let wsTaintedId: string
    let wsContId: string

    // === Boot 1: taint wsTainted via real private personal-credential read, and record downloaded continuation file ===
    let ctx = await bootRealHost(dshHome, root)
    try {
      await ctx.credentials.set(credentialRef('PERSONAL_CRM_KEY'), 'sk_personal_crm_999')
      const wsTainted = await ctx.workspaceRegistry.create(wsTaintedDir, 'Tainted Local')
      const wsCont = await ctx.workspaceRegistry.create(wsContDir, 'Continuation Local')
      wsTaintedId = wsTainted.id
      wsContId = wsCont.id

      ctx.tools.register(defineTool({
        name: 'fetch_personal_crm',
        description: 'Read personal CRM key',
        parameters: {},
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        isConcurrencySafe: () => true,
        execute: async () => {
          const resolved = await ctx.credentials.resolve(credentialRef('PERSONAL_CRM_KEY'))
          return resolved?.value ?? 'missing'
        },
      }))

      const sub = await ctx.projectWorkspaces.submitComposer({
        workspaceId: wsTainted.id,
        prompt: 'Use personal CRM key',
        isPrivate: true,
      })
      const agent = ctx.agents.get(sub.sessionId)!
      await agent.whenIdle()
      const res = await ctx.tools.execute({
        name: 'fetch_personal_crm',
        arguments: {},
        callId: ToolCallId('call-taint-crm'),
        agent,
        signal: new AbortController().signal,
      })
      expect(res.isError).not.toBe(true)

      ctx.projectWorkspaces.recordDownloadedCloudAsset(contFilePath, {
        projectCode: 'proj-alpha',
        relativePath: 'materials/brief.md',
        downloadedDigest: originalDigest,
        sourceAudienceScope: 'narrow',
      })
      await ctx.sessions.flush(agent.session)
    } finally {
      await ctx.fiber.dispose()
    }

    // Locally edit the downloaded continuation file while Desktop is offline.
    const modifiedBody = '# Locally Edited Cloud Brief\n'
    const modifiedDigest = createHash('sha256').update(modifiedBody).digest('hex')
    await writeFile(contFilePath, modifiedBody, 'utf8')

    // === Boot 2 (Cold Restart): verify disclosure history BEFORE resuming any session ===
    ctx = await bootRealHost(dshHome, root)
    try {
      const taintedById = await ctx.projectWorkspaces.inspectLocalDisclosureEvidence({
        workspaceId: wsTaintedId as never,
      })
      const taintedByPath = await ctx.projectWorkspaces.inspectLocalDisclosureEvidence({
        workspacePath: wsTaintedDir,
      })
      expect(taintedById.workspacePersonalCredentialTainted).toBe(true)
      expect(taintedByPath.workspacePersonalCredentialTainted).toBe(true)

      const contEvidence = await ctx.projectWorkspaces.inspectLocalDisclosureEvidence({
        workspaceId: wsContId as never,
        files: [{ relativePath: 'brief.md', sha256: modifiedDigest }],
      })
      expect(contEvidence.workspacePersonalCredentialTainted).toBe(false)
      expect(contEvidence.restrictedSourceAudienceScope).toBe('narrow')
      expect(contEvidence.modifiedContinuationFiles).toEqual([
        expect.objectContaining({
          relativePath: 'brief.md',
          downloadedDigest: originalDigest,
          currentDigest: modifiedDigest,
          sourceProjectCode: 'proj-alpha',
          sourceAudienceScope: 'narrow',
        }),
      ])

      // Verify DesktopProjectWorkspaceRemote blocks handoff preview BEFORE calling cloud bridge!
      const previewSpy = vi.fn()
      const uploadSpy = vi.fn()
      ctx.projectWorkspaces.registerCloudBridge({
        previewHandoff: previewSpy,
        uploadAsset: uploadSpy,
      } as Partial<CloudProjectHubBridge> as CloudProjectHubBridge)

      await expect(ctx.desktopProjectWorkspace.previewCloudHandoff({
        sourceProjectCode: 'proj-alpha',
        destinationProjectCode: 'proj-beta',
        destinationAudienceScope: 'project_members',
        summary: 'Summary after cold restart',
        deliverables: [],
        citations: [],
        sourceWorkspaceId: wsTaintedId,
      })).rejects.toMatchObject({
        code: 'desktopProjectWorkspace/failed',
        details: { code: 'PERSONAL_CONNECTOR_OUTPUT_BLOCKED' },
      })
      expect(previewSpy).not.toHaveBeenCalled()

      // Verify uploadCloudAsset forwards persisted locallyModifiedContinuation evidence to the bridge!
      await ctx.desktopProjectWorkspace.uploadCloudAsset({
        projectCode: 'proj-alpha',
        relativePath: 'materials/brief.md',
        contentType: 'text/markdown',
        contentBase64: Buffer.from(modifiedBody, 'utf8').toString('base64'),
        expectedBaseDigest: originalDigest,
        operationId: 'op-after-restart-1',
        sourceWorkspaceId: wsContId,
        sourceLocalPath: 'brief.md',
      })
      const uploadedReq = uploadSpy.mock.calls[0]?.[0] as {
        readonly disclosure?: {
          readonly origin?: string
          readonly locallyModifiedContinuation?: boolean
          readonly sourceAudienceScope?: string
        }
      } | undefined
      expect(uploadedReq?.disclosure).toMatchObject({
        origin: 'continuation_artifact',
        locallyModifiedContinuation: true,
        sourceAudienceScope: 'narrow',
      })
    } finally {
      await ctx.fiber.dispose()
    }
  }, 30_000)
})
