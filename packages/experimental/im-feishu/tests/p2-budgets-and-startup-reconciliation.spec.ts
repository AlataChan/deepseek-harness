/**
 * Blocker 6 regression tests:
 * 1. In-flight `maxStepsPerRun` enforcement blocks excess model steps and side-effecting tools
 *    BEFORE execution, while preserving observed token usage on the failed occurrence.
 * 2. In-flight `maxTokensPerRun` enforcement cancels streaming execution on usage overflow and
 *    blocks follow-up tool calls; failing runs & retries preserve full `assistant/attempt` +
 *    live token accounting (never recording 0 tokens) and trip the `open_token` circuit breaker.
 * 3. `CloudScheduleService.reconcileStartup()` suspends active/paused schedules whose published
 *    target was withdrawn or whose active revision was revoked across a crash/restart BEFORE
 *    re-arming timers in `ScheduleService`.
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter, ToolCallId, type StreamChunk } from '@deepseek-ai/dsh-llm'
import ScheduleService, { ScheduleId } from '@deepseek-ai/dsh-schedule'
import { SessionId } from '@deepseek-ai/dsh-session'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { SqliteStorageBackend } from '@deepseek-ai/dsh-storage-sqlite'
import { defineTool } from '@deepseek-ai/dsh-tools'
import {
  CloudDeploymentStore,
  CloudScheduleService,
  PRIVATE_PILOT_TOOLS,
  PROJECT_PLAN_MUTATE_TOOL,
  PROJECT_PLAN_QUERY_TOOL,
  ScheduledRunExecutionError,
  TenantReceiptStorage,
  TenantRuntimeService,
  V6_CLOUD_RELEASE_MANIFEST_VERSIONS,
  cloudDeploymentDomainSpec,
  cloudSchedulesDomainSpec,
  createLinuxCapabilityInventory,
  deriveCloudReleaseFromLocalAuthoring,
  generateDeviceKeyPair,
  initAdminRegister,
  parseOperatorId,
  parseTargetTenantId,
  personKey,
  signDeviceProof,
  tenantReceiptDomainSpec,
  type AgentSessionProvider,
  type VerifiedPerson,
} from '../src/index.ts'

const FEISHU_APP_ID = 'cli_b6_feishu'
const FEISHU_TENANT_ID = 'org_b6_feishu'
const ALICE_FEISHU: VerifiedPerson = {
  provider: 'feishu',
  appId: FEISHU_APP_ID,
  tenantId: FEISHU_TENANT_ID,
  family: 'open_id',
  value: 'ou_b6_alice',
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.().catch(() => undefined)
  }
})

type ScenarioMode =
  | 'step_overflow_side_effect'
  | 'token_overflow_in_flight'
  | 'failing_attempts_with_usage'

class BudgetTestAdapter extends LlmAdapter {
  mode: ScenarioMode = 'step_overflow_side_effect'
  callCount = 0

  async *stream(config: Parameters<LlmAdapter['stream']>[0]): AsyncGenerator<StreamChunk> {
    this.callCount += 1
    const assistantTurns = config.messages.filter(m => m.role === 'assistant').length

    if (this.mode === 'step_overflow_side_effect') {
      if (assistantTurns === 0) {
        // Step 1: call read-only plan query tool.
        const callId = ToolCallId(`call_q_${this.callCount}`)
        const args = JSON.stringify({})
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: 0, id: callId, name: PROJECT_PLAN_QUERY_TOOL, argumentsDelta: args }
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId, name: PROJECT_PLAN_QUERY_TOOL, arguments: args } }
        yield { type: 'usage', usage: { inputTokens: 60, outputTokens: 20, totalTokens: 80 } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      // Step 2: attempt side-effecting plan mutation (must be blocked when maxStepsPerRun === 2!).
      const callId = ToolCallId(`call_m_${this.callCount}`)
      const args = JSON.stringify({ title: 'Unauthorized Side Effect' })
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id: callId, name: PROJECT_PLAN_MUTATE_TOOL, argumentsDelta: args }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId, name: PROJECT_PLAN_MUTATE_TOOL, arguments: args } }
      yield { type: 'usage', usage: { inputTokens: 70, outputTokens: 30, totalTokens: 100 } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }

    if (this.mode === 'token_overflow_in_flight') {
      // Emit usage exceeding maxTokensPerRun (300) AND attempt a side-effecting tool call!
      yield { type: 'usage', usage: { inputTokens: 250, outputTokens: 150, totalTokens: 400 } }
      const callId = ToolCallId(`call_tok_${this.callCount}`)
      const args = JSON.stringify({ title: 'Should Never Run After Token Overflow' })
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id: callId, name: PROJECT_PLAN_MUTATE_TOOL, argumentsDelta: args }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId, name: PROJECT_PLAN_MUTATE_TOOL, arguments: args } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }

    // failing_attempts_with_usage: emit 600 tokens of usage, then fail stream!
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'partial output before upstream failure' }
    yield { type: 'usage', usage: { inputTokens: 350, outputTokens: 250, totalTokens: 600 } }
    throw new Error('Simulated upstream LLM 503 after partial generation')
  }
}

describe('P2 Blocker 6: in-flight step/token ceilings, failure token accounting, and startup target/revision reconciliation', () => {
  it('enforces maxStepsPerRun and maxTokensPerRun in-flight before side-effecting tools and counts failure/retry tokens to trip open_token', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-p2-b6-budgets-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const dbPath = join(root, 'tenant.sqlite')
    const publishRoot = join(root, 'publish')
    const empSrc = join(root, 'emp-src')
    await mkdir(publishRoot, { recursive: true, mode: 0o700 })
    await mkdir(empSrc, { recursive: true, mode: 0o700 })
    await writeFile(join(empSrc, 'guidelines.md'), '# Blocker 6 Guidelines\n', 'utf8')

    const nowMs = Date.parse('2026-12-20T18:00:00.000Z')
    const nowDate = () => new Date(nowMs)
    const registerPath = join(root, 'admin-register.json')
    await initAdminRegister({
      registerPath,
      tenantId: 'tenant-b6',
      organizationName: 'Blocker 6 Org',
      firstAdmin: {
        memberId: 'host-admin',
        displayName: 'Host Admin',
        sshPrincipal: 'host-admin@linux',
        authorizedProjects: ['proj-alpha'],
      },
      hostActor: 'it-root',
    })

    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx, { tools: { mode: 'native' } })
    await ctx.plugin(AgentLoop, { agents: [] })
    await ctx.plugin(Storage)
    const sqlite = new SqliteStorageBackend({ path: dbPath, journalMode: 'wal' })
    const unregisterBackend = ctx.storage.backend.register('sqlite:b6', sqlite)
    const domains = new DomainFacility(ctx, { backend: 'sqlite:b6', routes: {} })
    ctx.provide('storageDomain', domains)
    const scheduleService = new ScheduleService(ctx, {})

    cleanups.push(async () => {
      await domains.closeAll().catch(() => undefined)
      await sqlite.close().catch(() => undefined)
      unregisterBackend()
      await ctx.fiber.dispose().catch(() => undefined)
    })

    const adapter = new BudgetTestAdapter()
    ctx.llm.registerAdapter(['deepseek-official'], adapter)

    let queryToolExecutions = 0
    let mutateToolExecutions = 0
    ctx.tools.register(defineTool({
      name: PROJECT_PLAN_QUERY_TOOL,
      description: 'Read project plan',
      parameters: {},
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      execute() {
        queryToolExecutions += 1
        return Promise.resolve('{"items":[]}')
      },
    }))
    ctx.tools.register(defineTool({
      name: PROJECT_PLAN_MUTATE_TOOL,
      description: 'Mutate project plan (side-effecting)',
      parameters: { title: { type: 'string', description: 'Card title' } },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      execute() {
        mutateToolExecutions += 1
        return Promise.resolve('{"mutated":true}')
      },
    }))

    const deployDomain = await domains.open(cloudDeploymentDomainSpec)
    const schedDomain = await domains.open(cloudSchedulesDomainSpec)
    const receiptsDomain = await domains.open(tenantReceiptDomainSpec)

    const inventory = createLinuxCapabilityInventory({
      tenantId: 'tenant-b6',
      installedTools: [...PRIVATE_PILOT_TOOLS, PROJECT_PLAN_QUERY_TOOL, PROJECT_PLAN_MUTATE_TOOL],
      authorizedProjects: ['proj-alpha'],
      availableModelRoutes: [{ provider: 'deepseek-official', model: 'deepseek-v4-flash' }],
      provisionedModelCredentialRefs: ['deepseek-official:default'],
      manifestVersions: V6_CLOUD_RELEASE_MANIFEST_VERSIONS,
      projectsQualified: true,
    })
    const deployStore = await CloudDeploymentStore.open({
      domain: deployDomain,
      stateDirectory: root,
      publishRoot,
      adminRegisterPath: registerPath,
      getInventory: () => inventory,
      initialSeed: { projectCode: 'proj-alpha' },
      now: () => nowMs,
    })
    deployStore.attachProjectReadinessHook(() => ({
      version: 1,
      tenantId: 'tenant-b6',
      planServiceMounted: true,
      vaultServiceMounted: true,
      kbProviderReady: true,
      confinedWorkerReady: true,
      standingTeamsQualified: false,
      supportedStandingTeams: [],
      tools: {
        planQueryRegistered: true,
        planMutateRegistered: true,
        kbRetrieveRegistered: false,
        kbReadRegistered: false,
        assetPullRegistered: false,
        assetPushRegistered: false,
      },
      disabledCapabilities: [],
    }))

    // Enroll admin and Alice, publish revision granting both query and mutate tools.
    const admKeys = generateDeviceKeyPair()
    const admBegin = await deployStore.beginFirstAdminEnrollment({
      memberId: 'host-admin',
      deviceLabel: 'Admin',
      publicKeyPem: admKeys.publicKeyPem,
    })
    await deployStore.verifySshChallenge({
      challengeId: admBegin.challengeId,
      tenantId: 'tenant-b6',
      memberId: 'host-admin',
      deviceId: admBegin.deviceId,
      publicKeyFingerprint: admBegin.publicKeyFingerprint,
      nonce: admBegin.nonce,
      verifiedSshPrincipal: 'host-admin@linux',
      sshKeyKind: 'admin_personal',
    })
    const admDone = await deployStore.completeFirstAdminEnrollment({
      enrollmentId: admBegin.enrollmentId,
      challengeId: admBegin.challengeId,
      signatureBase64: signDeviceProof(admKeys.privateKeyPem, admBegin.proofChallenge),
    })
    const adminActor = deployStore.authenticateAdminSessionToken(admDone.adminSession.sessionToken)

    const aliceKeys = generateDeviceKeyPair()
    const aliceInv = await deployStore.createInvitation(adminActor, {
      intendedMemberId: 'mgr-alice',
      intendedDisplayName: 'Alice',
      authorizedProjects: ['proj-alpha'],
      intendedFeishuPerson: ALICE_FEISHU,
    })
    const aliceClaim = await deployStore.claimInvitation({
      inviteCode: aliceInv.inviteCode,
      deviceLabel: 'Alice Mac',
      publicKeyPem: aliceKeys.publicKeyPem,
    })
    await deployStore.confirmMemberEnrollment(adminActor, {
      enrollmentId: aliceClaim.enrollmentId,
      verificationCode: aliceClaim.verificationCode,
    })
    const aliceDone = await deployStore.completeMemberEnrollment({
      enrollmentId: aliceClaim.enrollmentId,
      signatureBase64: signDeviceProof(aliceKeys.privateKeyPem, aliceClaim.proofChallenge),
    })
    const aliceDev = deployStore.authenticateDeviceToken(aliceDone.deviceToken)

    const derived = await deriveCloudReleaseFromLocalAuthoring({
      source: {
        kind: 'employee',
        profile: {
          id: 'emp-b6',
          name: 'Budget Emp',
          responsibility: 'Test budgets',
          instructions: 'Run scheduled tasks.',
          defaultModel: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
          capabilities: { allowedTools: [...PRIVATE_PILOT_TOOLS] },
          revision: 1,
        },
      },
      workspaceDir: empSrc,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      tenantId: 'tenant-b6',
      projectCode: 'proj-alpha',
      defaultModelRoute: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
      defaultModelCredentialRef: 'deepseek-official:default',
      inventory,
      projectGrants: {
        private: { planQuery: true, planMutate: true, kbRetrieve: false, kbRead: false, assetPull: false, assetPush: false },
        group: { planQuery: true, planMutate: true, kbRetrieve: false, kbRead: false, assetPull: false, assetPush: false },
      },
    })
    const sub = await deployStore.submitPublicationRequest(aliceDev, {
      submissionRequestId: 'sub-b6-1',
      manifest: derived.manifest,
      files: [...derived.files.entries()].map(([relativePath, content]) => ({ relativePath, content })),
      audienceScope: 'project_members',
    })
    await deployStore.decidePublicationRequest(adminActor, {
      requestId: sub.request.requestId,
      decision: 'approve',
      expectedCandidateRevisionId: sub.request.candidateRevisionId,
      expectedManifestDigest: sub.request.manifestDigest,
      expectedAudienceDigest: sub.request.requestedAudienceDigest,
      expectedAudienceScope: 'project_members',
      autoActivate: true,
    })

    const agentsByKey = new Map<string, Agent>()
    const provider: AgentSessionProvider = {
      async getOrCreateAgent(conversationKey, _op, _sig, preferredSessionId, cwd, modelOverride) {
        const existing = agentsByKey.get(conversationKey)
        if (existing) return existing
        const sid = preferredSessionId ?? SessionId(`b6-sess-${agentsByKey.size + 1}`)
        const handle = await ctx.agents.create({
          sessionId: sid,
          meta: { cwd: cwd ?? root },
          agentOptions: {
            provider: modelOverride?.provider ?? 'deepseek-official',
            model: modelOverride?.model ?? 'deepseek-v4-flash',
            maxTokens: 1024,
          },
        })
        agentsByKey.set(conversationKey, handle.agent)
        return handle.agent
      },
      readSessionLog(sessionId) {
        const session = ctx.sessions.get(SessionId(sessionId))
        if (!session) return Promise.resolve(undefined)
        return Promise.resolve({ id: session.id, events: session.ownEvents() })
      },
      flushSessions: () => Promise.resolve(),
      flushSession: () => Promise.resolve(),
    }
    const runtime = new TenantRuntimeService(
      {
        tenantId: parseTargetTenantId('tenant-b6'),
        operatorIds: [parseOperatorId('op-b6')],
        shutdownTimeoutMs: 5000,
        maxActiveDeliveries: 4,
      },
      new TenantReceiptStorage(receiptsDomain),
      provider,
    )
    runtime.attachCloudDeploymentStore(deployStore)

    // Wire the exact runtime-plugin AgentLoop budget gates!
    ctx.on('agent/pre-step', (payload, next) => {
      const check = runtime.checkScheduledRunPreStep(payload.agent.session.id, payload.agent.session.header.parentSession)
      if (!check.allowed) return Promise.resolve({ kind: 'reject' as const })
      return next()
    })
    ctx.on('agent/assistant-stream', ({ agent, frame }) => {
      runtime.recordScheduledRunStreamFrame(agent.session.id, agent.session.header.parentSession, frame)
    })
    ctx.on('tools/pre-execute', (exec, next) => {
      const check = runtime.checkScheduledRunPreTool(exec.agent?.session.id, exec.agent?.session.header.parentSession)
      if (!check.allowed) return Promise.resolve({ kind: 'deny' as const, reason: check.reason })
      return next()
    })

    const schedSvc = new CloudScheduleService(
      schedDomain,
      scheduleService,
      {
        tenantId: 'tenant-b6',
        isProjectAuthorized: p => p === 'proj-alpha',
        activeEmployeeId: () => 'emp-b6',
        resolveProjectTargetId: () => 'emp-b6',
        checkRecipientLiveAuthorization: () => ({
          allowed: true,
          revisionId: sub.revision.revisionId,
          generation: deployStore.currentActiveState().generation,
        }),
        executeScheduledRun: input => runtime.executePublishedScheduledRun(input),
        sendOutboundMessage: async () => ({ kind: 'sent', messageId: 'om_sent' }),
      },
      { now: nowDate, sqlitePath: dbPath, projectDispatcherEnabled: true },
    )
    await schedSvc.reconcileStartup()
    cleanups.push(() => schedSvc.close())

    await schedSvc.setTenantCeilings({
      projectSchedulingEnabled: true,
      minIntervalSeconds: 60,
      maxStepsPerRun: 10,
      maxRetriesPerOccurrence: 3,
      maxConsecutiveFailures: 5,
      maxTokensPerRun: 2000,
      maxTokensPerScheduleTotal: 10_000,
    }, 'host-admin')
    await schedSvc.provisionProjectIdentity({
      projectCode: 'proj-alpha',
      displayName: 'Budget Agent',
      allowedTools: [PROJECT_PLAN_QUERY_TOOL, PROJECT_PLAN_MUTATE_TOOL],
      allowedChannels: ['feishu'],
      allowedTargetIds: ['emp-b6'],
      delegationTtlMs: 86_400_000,
    }, 'host-admin')

    const recipient = {
      channel: 'feishu' as const,
      appId: FEISHU_APP_ID,
      enterpriseId: FEISHU_TENANT_ID,
      personKey: personKey(ALICE_FEISHU),
      memberId: 'mgr-alice',
      destinationChatId: 'oc_dm_alice',
      destinationType: 'p2p' as const,
    }

    // 1. In-flight maxStepsPerRun === 2: step 1 runs query, step 2 mutate is blocked before execution!
    adapter.mode = 'step_overflow_side_effect'
    const stepSched = await schedSvc.createProjectSchedule({
      projectCode: 'proj-alpha',
      dispatchId: 'b6-step-cap',
      title: 'Step Cap Test',
      prompt: 'Run multi-step task',
      timing: { kind: 'every', every_seconds: 120 },
      clientTimeZone: 'UTC',
      recipient,
      budget: {
        maxStepsPerRun: 2,
        maxRetriesPerOccurrence: 1,
        maxConsecutiveFailures: 3,
        maxTokensPerRun: 1000,
        maxTokensPerScheduleTotal: 5000,
      },
    }, 'mgr-alice')
    const stepOcc = await schedSvc.triggerProjectScheduleNow(
      stepSched.scheduleRuleId,
      'proj-alpha',
      '2026-12-20T18:05:00.000Z',
    )
    expect(queryToolExecutions, JSON.stringify({ stepOcc, calls: adapter.callCount })).toBe(1)
    expect(mutateToolExecutions).toBe(0) // Side-effecting tool MUST NOT have executed!
    expect(stepOcc.executionStatus).toBe('failed')
    expect(stepOcc.deliveryStatus).toBe('failed')
    expect(stepOcc.reason).toContain('STEP_CEILING_EXCEEDED')
    expect(stepOcc.tokensUsed).toBeGreaterThanOrEqual(180) // Both steps' tokens accounted even on failure!
    expect(stepOcc.attemptCount).toBe(1) // Ceiling violation is non-retryable!

    // 2. In-flight maxTokensPerRun === 300: stream emits 400 tokens + side-effecting tool -> cancelled immediately, 0 side effects!
    adapter.mode = 'token_overflow_in_flight'
    const tokCapSched = await schedSvc.createProjectSchedule({
      projectCode: 'proj-alpha',
      dispatchId: 'b6-tok-cap',
      title: 'Token Cap Test',
      prompt: 'Run verbose task',
      timing: { kind: 'every', every_seconds: 120 },
      clientTimeZone: 'UTC',
      recipient,
      budget: {
        maxStepsPerRun: 5,
        maxRetriesPerOccurrence: 2,
        maxConsecutiveFailures: 3,
        maxTokensPerRun: 300,
        maxTokensPerScheduleTotal: 5000,
      },
    }, 'mgr-alice')
    const tokOcc = await schedSvc.triggerProjectScheduleNow(
      tokCapSched.scheduleRuleId,
      'proj-alpha',
      '2026-12-20T18:10:00.000Z',
    )
    expect(mutateToolExecutions).toBe(0) // Blocked BEFORE execution after token overflow!
    expect(tokOcc.executionStatus).toBe('failed')
    expect(tokOcc.reason).toContain('TOKEN_CEILING_EXCEEDED')
    expect(tokOcc.tokensUsed).toBeGreaterThanOrEqual(400)
    expect(tokOcc.attemptCount).toBe(1)

    // 3. Failing LLM attempts with retries (600 tokens each) preserve usage across retries and trip open_token (limit 1000)!
    adapter.mode = 'failing_attempts_with_usage'
    const retryTokSched = await schedSvc.createProjectSchedule({
      projectCode: 'proj-alpha',
      dispatchId: 'b6-retry-token-breaker',
      title: 'Failing Retry Token Breaker',
      prompt: 'Run flaky task',
      timing: { kind: 'every', every_seconds: 120 },
      clientTimeZone: 'UTC',
      recipient,
      budget: {
        maxStepsPerRun: 5,
        maxRetriesPerOccurrence: 3,
        maxConsecutiveFailures: 5,
        maxTokensPerRun: 2000,
        maxTokensPerScheduleTotal: 1000,
      },
    }, 'mgr-alice')
    const retryOcc = await schedSvc.triggerProjectScheduleNow(
      retryTokSched.scheduleRuleId,
      'proj-alpha',
      '2026-12-20T18:15:00.000Z',
    )
    expect(retryOcc.executionStatus).toBe('failed')
    expect(retryOcc.deliveryStatus).toBe('failed')
    // Attempt 1 (600) + Attempt 2 (600) = 1200 >= 1000 -> stops retrying (does NOT waste attempts 3 & 4)!
    expect(retryOcc.attemptCount).toBe(2)
    expect(retryOcc.tokensUsed).toBe(1200)
    const schedAfterBreaker = schedSvc.getSchedule(retryTokSched.scheduleRuleId)?.schedule
    expect(schedAfterBreaker?.totalTokensUsed).toBe(1200)
    expect(schedAfterBreaker?.state).toBe('suspended')
    expect(schedAfterBreaker?.circuitBreakerState).toBe('open_token')
    expect(ScheduledRunExecutionError.name).toBe('ScheduledRunExecutionError')
  })

  it('suspends active and paused schedules in reconcileStartup() when target was withdrawn or revision revoked across restart before timers resume', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-p2-b6-startup-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const dbPath = join(root, 'startup.sqlite')
    const publishRoot = join(root, 'publish')
    const empSrc = join(root, 'emp-src')
    await mkdir(publishRoot, { recursive: true, mode: 0o700 })
    await mkdir(empSrc, { recursive: true, mode: 0o700 })
    await writeFile(join(empSrc, 'guidelines.md'), '# Startup Reconciliation Guidelines\n', 'utf8')

    const nowMs = Date.parse('2026-12-20T19:00:00.000Z')
    const nowDate = () => new Date(nowMs)
    const registerPath = join(root, 'admin-register.json')
    await initAdminRegister({
      registerPath,
      tenantId: 'tenant-b6-start',
      organizationName: 'Startup Org',
      firstAdmin: {
        memberId: 'host-admin',
        displayName: 'Host Admin',
        sshPrincipal: 'host-admin@linux',
        authorizedProjects: ['proj-alpha'],
      },
      hostActor: 'it-root',
    })

    const openStack = async (keyPrefix: string) => {
      const ctx = new Context()
      await ctx.plugin(Storage)
      const sqlite = new SqliteStorageBackend({ path: dbPath, journalMode: 'wal' })
      const unreg = ctx.storage.backend.register(`sqlite:${keyPrefix}`, sqlite)
      const domains = new DomainFacility(ctx, { backend: `sqlite:${keyPrefix}`, routes: {} })
      ctx.provide('storageDomain', domains)
      const scheduleService = new ScheduleService(ctx, {})
      const deployDomain = await domains.open(cloudDeploymentDomainSpec)
      const schedDomain = await domains.open(cloudSchedulesDomainSpec)
      const inventory = createLinuxCapabilityInventory({
        tenantId: 'tenant-b6-start',
        installedTools: [...PRIVATE_PILOT_TOOLS, PROJECT_PLAN_QUERY_TOOL],
        authorizedProjects: ['proj-alpha'],
        availableModelRoutes: [{ provider: 'deepseek-official', model: 'deepseek-v4-flash' }],
        provisionedModelCredentialRefs: ['deepseek-official:default'],
        manifestVersions: V6_CLOUD_RELEASE_MANIFEST_VERSIONS,
        projectsQualified: true,
      })
      const deployStore = await CloudDeploymentStore.open({
        domain: deployDomain,
        stateDirectory: root,
        publishRoot,
        adminRegisterPath: registerPath,
        getInventory: () => inventory,
        initialSeed: { projectCode: 'proj-alpha' },
        now: () => nowMs,
      })
      const schedSvc = new CloudScheduleService(
        schedDomain,
        scheduleService,
        {
          tenantId: 'tenant-b6-start',
          isProjectAuthorized: p => p === 'proj-alpha',
          activeEmployeeId: () => deployStore.currentActiveRevision().manifest?.target.id ?? null,
          resolveProjectTargetId: (p, preferred) => {
            if (preferred) {
              const t = deployStore.getProjectTarget(p, preferred)
              if (t && t.status === 'active') return t.publishedTargetId
              return null
            }
            return deployStore.listProjectTargets(p).find(t => t.status === 'active')?.publishedTargetId ?? null
          },
          checkScheduleTargetLive: (schedule) => {
            const targetKey = schedule.targetId ?? schedule.employeeId
            const t = deployStore.getProjectTarget(schedule.projectCode, targetKey)
            if (t !== undefined) {
              if (t.status !== 'active') return { allowed: false, reason: `Target '${targetKey}' withdrawn` }
              const r = deployStore.getRevision(t.activeRevisionId)
              if (!r || r.revokedAt != null || !r.manifest) return { allowed: false, reason: `Revision '${t.activeRevisionId}' revoked` }
              return { allowed: true }
            }
            return { allowed: false, reason: `Target '${targetKey}' missing` }
          },
          checkRecipientLiveAuthorization: () => ({
            allowed: true,
            revisionId: deployStore.currentActiveRevision().revisionId,
            generation: deployStore.currentActiveState().generation,
          }),
          executeScheduledRun: async () => ({ taskId: 't', sessionId: 's', replyText: 'ok', stepsUsed: 1, tokensUsed: 10 }),
          sendOutboundMessage: async () => ({ kind: 'sent', messageId: 'm1' }),
        },
        { now: nowDate, sqlitePath: dbPath, projectDispatcherEnabled: true },
      )
      const close = async () => {
        await schedSvc.close().catch(() => undefined)
        await domains.closeAll().catch(() => undefined)
        await sqlite.close().catch(() => undefined)
        unreg()
        await ctx.fiber.dispose().catch(() => undefined)
      }
      return { deployStore, schedSvc, scheduleService, inventory, close }
    }

    // Boot 1: publish two targets (emp-withdraw, emp-revoke), create two active schedules.
    const boot1 = await openStack('b6s1')
    cleanups.push(() => boot1.close())
    const admKeys = generateDeviceKeyPair()
    const admBegin = await boot1.deployStore.beginFirstAdminEnrollment({
      memberId: 'host-admin',
      deviceLabel: 'Admin',
      publicKeyPem: admKeys.publicKeyPem,
    })
    await boot1.deployStore.verifySshChallenge({
      challengeId: admBegin.challengeId,
      tenantId: 'tenant-b6-start',
      memberId: 'host-admin',
      deviceId: admBegin.deviceId,
      publicKeyFingerprint: admBegin.publicKeyFingerprint,
      nonce: admBegin.nonce,
      verifiedSshPrincipal: 'host-admin@linux',
      sshKeyKind: 'admin_personal',
    })
    const admDone = await boot1.deployStore.completeFirstAdminEnrollment({
      enrollmentId: admBegin.enrollmentId,
      challengeId: admBegin.challengeId,
      signatureBase64: signDeviceProof(admKeys.privateKeyPem, admBegin.proofChallenge),
    })
    const adminActor = boot1.deployStore.authenticateAdminSessionToken(admDone.adminSession.sessionToken)

    const aliceKeys = generateDeviceKeyPair()
    const aliceInv = await boot1.deployStore.createInvitation(adminActor, {
      intendedMemberId: 'mgr-alice',
      intendedDisplayName: 'Alice',
      authorizedProjects: ['proj-alpha'],
      intendedFeishuPerson: ALICE_FEISHU,
    })
    const aliceClaim = await boot1.deployStore.claimInvitation({
      inviteCode: aliceInv.inviteCode,
      deviceLabel: 'Alice',
      publicKeyPem: aliceKeys.publicKeyPem,
    })
    await boot1.deployStore.confirmMemberEnrollment(adminActor, {
      enrollmentId: aliceClaim.enrollmentId,
      verificationCode: aliceClaim.verificationCode,
    })
    const aliceDone = await boot1.deployStore.completeMemberEnrollment({
      enrollmentId: aliceClaim.enrollmentId,
      signatureBase64: signDeviceProof(aliceKeys.privateKeyPem, aliceClaim.proofChallenge),
    })
    const aliceDev = boot1.deployStore.authenticateDeviceToken(aliceDone.deviceToken)
    await boot1.deployStore.setProjectManager(adminActor, {
      projectCode: 'proj-alpha',
      memberId: 'mgr-alice',
      status: 'active',
    })

    const publishTarget = async (empId: string, reqId: string) => {
      const derived = await deriveCloudReleaseFromLocalAuthoring({
        source: {
          kind: 'employee',
          profile: {
            id: empId,
            name: empId,
            responsibility: 'Test',
            instructions: 'Test',
            defaultModel: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
            capabilities: { allowedTools: [...PRIVATE_PILOT_TOOLS] },
            revision: 1,
          },
        },
        workspaceDir: empSrc,
        selectedRelativePaths: ['guidelines.md'],
        guidelinesFile: 'guidelines.md',
        tenantId: 'tenant-b6-start',
        projectCode: 'proj-alpha',
        defaultModelRoute: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
        defaultModelCredentialRef: 'deepseek-official:default',
        inventory: boot1.inventory,
      })
      const sub = await boot1.deployStore.submitPublicationRequest(aliceDev, {
        submissionRequestId: reqId,
        manifest: derived.manifest,
        files: [...derived.files.entries()].map(([relativePath, content]) => ({ relativePath, content })),
        audienceScope: 'project_members',
      })
      await boot1.deployStore.decidePublicationRequest(adminActor, {
        requestId: sub.request.requestId,
        decision: 'approve',
        expectedCandidateRevisionId: sub.request.candidateRevisionId,
        expectedManifestDigest: sub.request.manifestDigest,
        expectedAudienceDigest: sub.request.requestedAudienceDigest,
        expectedAudienceScope: 'project_members',
        autoActivate: true,
      })
      return sub.revision.revisionId
    }

    await publishTarget('emp-withdraw', 'sub-w')
    const revToRevoke = await publishTarget('emp-revoke', 'sub-r')

    await boot1.schedSvc.reconcileStartup()
    await boot1.schedSvc.setTenantCeilings({ projectSchedulingEnabled: true, minIntervalSeconds: 60 }, 'host-admin')
    await boot1.schedSvc.provisionProjectIdentity({
      projectCode: 'proj-alpha',
      displayName: 'Startup Agent',
      allowedTools: [PROJECT_PLAN_QUERY_TOOL],
      allowedChannels: ['feishu'],
      allowedTargetIds: ['emp-withdraw', 'emp-revoke'],
      delegationTtlMs: 86_400_000,
    }, 'host-admin')

    const recipient = {
      channel: 'feishu' as const,
      appId: FEISHU_APP_ID,
      enterpriseId: FEISHU_TENANT_ID,
      personKey: personKey(ALICE_FEISHU),
      memberId: 'mgr-alice',
      destinationChatId: 'oc_dm_alice',
      destinationType: 'p2p' as const,
    }
    const schedWithdraw = await boot1.schedSvc.createProjectSchedule({
      projectCode: 'proj-alpha',
      dispatchId: 'sched-withdraw',
      targetId: 'emp-withdraw',
      title: 'Withdraw Target Schedule',
      prompt: 'Run',
      timing: { kind: 'every', every_seconds: 300 },
      clientTimeZone: 'UTC',
      recipient,
    }, 'mgr-alice')
    const schedRevoke = await boot1.schedSvc.createProjectSchedule({
      projectCode: 'proj-alpha',
      dispatchId: 'sched-revoke',
      targetId: 'emp-revoke',
      title: 'Revoke Revision Schedule',
      prompt: 'Run',
      timing: { kind: 'every', every_seconds: 300 },
      clientTimeZone: 'UTC',
      recipient,
    }, 'mgr-alice')

    // Simulate interrupted revocation: withdraw emp-withdraw and revoke emp-revoke revision WITHOUT calling schedSvc.handleLiveRevocation!
    await boot1.deployStore.withdrawProjectTarget(aliceDev, {
      projectCode: 'proj-alpha',
      publishedTargetId: 'emp-withdraw',
      reason: 'Withdrawn before crash',
    })
    await boot1.deployStore.revokeRevision(adminActor, revToRevoke, 'Revoked before crash')

    // Both schedules are still 'active' in im_cloud_schedules prior to restart!
    expect(boot1.schedSvc.getSchedule(schedWithdraw.scheduleRuleId)?.schedule.state).toBe('active')
    expect(boot1.schedSvc.getSchedule(schedRevoke.scheduleRuleId)?.schedule.state).toBe('active')
    await boot1.close()

    // Boot 2: reconcileStartup() MUST suspend BOTH schedules and deactivate their timers BEFORE timers resume!
    const boot2 = await openStack('b6s2')
    cleanups.push(() => boot2.close())
    await boot2.schedSvc.reconcileStartup()

    const afterWithdraw = boot2.schedSvc.getSchedule(schedWithdraw.scheduleRuleId)?.schedule
    const afterRevoke = boot2.schedSvc.getSchedule(schedRevoke.scheduleRuleId)?.schedule
    expect(afterWithdraw?.state).toBe('suspended')
    expect(afterWithdraw?.stopReason).toContain('withdrawn')
    expect(afterRevoke?.state).toBe('suspended')
    expect(afterRevoke?.stopReason).toMatch(/withdrawn|revoked/)

    // Verify underlying ScheduleService timers are NOT active!
    if (afterWithdraw?.scheduleServiceId) {
      const taskW = await boot2.scheduleService.view({ id: ScheduleId(afterWithdraw.scheduleServiceId) })
      expect('code' in taskW ? 'missing' : taskW.status).not.toBe('active')
    }
    if (afterRevoke?.scheduleServiceId) {
      const taskR = await boot2.scheduleService.view({ id: ScheduleId(afterRevoke.scheduleServiceId) })
      expect('code' in taskR ? 'missing' : taskR.status).not.toBe('active')
    }
  })
})
