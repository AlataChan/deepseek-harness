/**
 * Linear, versioned, resumable Qinghe application checklist Flow runner.
 *
 * Fixed 3-step linear pipeline (`snapshot_inventory` -> `requirement_analysis` -> `citation_check`)
 * over existing `WorkflowEngine` and `Agent` seams, with zero changes to `agent-loop` and no
 * general branching or loop DSL.
 *
 * Crash-window contract:
 * 1. Workflow version, snapshot version, canonical paths, and private `runOutDir` are pinned in SQLite before execution.
 * 2. Every step (initial or resumed) re-checks the current grant and canonical `realpath`s + manifest integrity.
 * 3. Every step writes an atomic `.tmp` + `fsync` + `rename` artifact envelope BEFORE committing its SQLite checkpoint.
 * 4. Recovery after a crash between artifact commit and SQLite checkpoint reuses the verified durable artifact without replay.
 * 5. Recovery after a crash before artifact commit cleans orphan `.tmp` files, increments `attempt`, and safely reruns.
 * 6. Any `external_side_effect` step observed `in_flight` on recovery transitions to `uncertain` and holds without auto-replay.
 * 7. All model-visible inputs — including reused Step 0 results after restart — travel in standard `user/message` Session records.
 *
 * @module @deepseek-ai/dsh-experimental-agent-flow/runner
 */
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-working-directory'
import { createUserMessage, type AssistantMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { WorkflowEngine } from '@deepseek-ai/dsh-workflow'
import { verifyCitations } from './citations.ts'
import {
  buildSnapshotInventory,
  canonicalJson,
  cleanupStepTempFiles,
  confineFlowPath,
  readVerifiedStepArtifact,
  sha256Hex,
  verifyPinnedSnapshot,
  writeDurableStepArtifact,
  writeFileAtomic,
  type PinnedFlowPaths,
  type SnapshotInventoryLimits,
} from './paths.ts'
import { AgentFlowStore, type FlowStoreFailpoints } from './store.ts'
import {
  FLOW_STEP_IDS,
  QINGHE_CHECKLIST_WORKFLOW_ID,
  QINGHE_CHECKLIST_WORKFLOW_VERSION,
  FlowPathDeniedError,
  citationCheckResultSchema,
  parseFlowRunId,
  requirementAnalysisResultSchema,
  snapshotInventoryResultSchema,
  type CitationCheckResult,
  type FlowExecutorMode,
  type FlowRunId,
  type FlowRunRecord,
  type FlowSideEffectClass,
  type FlowStepId,
  type FlowStepRecord,
  type RequirementAnalysisResult,
  type SnapshotInventoryResult,
} from './types.ts'

const FILE_WRITE_TOOLS = new Set(['write', 'edit'])
const FLOW_ALLOWED_FILE_TOOLS = new Set(['read', 'write', 'edit'])
const PATH_FIELDS = ['file_path', 'path', 'target_file'] as const
const PATH_LISTS = ['paths', 'files'] as const

const REQUIREMENT_ANALYSIS_WORKFLOW_SCRIPT = `
phase('requirement_analysis')
const output = await agent(args.prompt)
return { output }
`.trim()

/** Grant re-verification hook supplied by the host authority (for example `TaskAuthority`). */
export interface FlowAuthorityHooks {
  /**
   * Re-check whether the requester still holds a valid grant for this run's project and task.
   * Called before execution starts and before every step (including resumed steps).
   * @param run - Pinned Flow run record.
   * @returns Allow or concrete revocation reason.
   */
  checkGrant(
    run: FlowRunRecord,
  ): Promise<{ readonly allowed: true } | { readonly allowed: false; readonly reason: string }>
    | { readonly allowed: true }
    | { readonly allowed: false; readonly reason: string }
}

/** Optional crash-window observer seam used by tests and Linux qualification fixtures. */
export interface FlowCrashObserver extends FlowStoreFailpoints {
  /** Fired after `.tmp` is fsynced and immediately before atomic `rename` to the durable step file. */
  readonly onBeforeDurableRename?: (event: {
    readonly runId: FlowRunId
    readonly stepIndex: number
    readonly stepId: FlowStepId
    readonly attempt: number
    readonly tmpPath: string
    readonly finalPath: string
  }) => Promise<void> | void
  /** Fired after durable step artifact commit (`fsync` + `rename`) and immediately before SQLite checkpoint commit. */
  readonly onBeforeCheckpointCommit?: (event: {
    readonly runId: FlowRunId
    readonly stepIndex: number
    readonly stepId: FlowStepId
    readonly attempt: number
    readonly artifactPath: string
  }) => Promise<void> | void
  /** Fired in `im-runtime` strictly after a Flow receipt is admitted and before the Flow run row is pinned. */
  readonly onAfterReceiptAdmittedBeforeRunPin?: (event: {
    readonly deliveryKey: string
    readonly taskId: string
    readonly sessionId: string
  }) => Promise<void> | void
  /** Optional per-delivery side-effect class override for exercising ambiguous external side effects through live dispatch. */
  readonly resolveStepSideEffectClasses?: (input: {
    readonly deliveryKey: string
    readonly prompt: string
  }) => Partial<Record<FlowStepId, FlowSideEffectClass>> | undefined
}

/** Validated runner settings supplied from deployment config (zero hardcoded tunables). */
export interface ChecklistFlowRunnerConfig extends SnapshotInventoryLimits {
  readonly executor: FlowExecutorMode
}

/** Input to start a new checklist Flow run. */
export interface StartChecklistFlowInput {
  readonly runId?: FlowRunId | undefined
  readonly deliveryKey: string
  readonly taskId: string
  readonly projectCode: string
  readonly projectTitle?: string | undefined
  readonly snapshotVersion: string
  readonly snapshotPath: string
  readonly guidelinesFile: string
  readonly runOutDir: string
  readonly personKey: string
  readonly prompt: string
  readonly agent: Agent
  readonly promptSource?: UserMessage['source'] | undefined
  readonly stepSideEffectClasses?: Partial<Record<FlowStepId, FlowSideEffectClass>> | undefined
  readonly signal?: AbortSignal | undefined
}

/** Input to resume an already-pinned Qinghe checklist Flow run after restart or interruption. */
export interface ResumeChecklistFlowInput {
  readonly runId: FlowRunId
  readonly agent: Agent
  readonly promptSource?: UserMessage['source'] | undefined
  readonly signal?: AbortSignal | undefined
}

/** Terminal outcome returned by `start` or `resume`. */
export type ChecklistFlowOutcome =
  | {
    readonly status: 'completed'
    readonly run: FlowRunRecord
    readonly steps: readonly FlowStepRecord[]
    readonly inventory: SnapshotInventoryResult
    readonly analysis: RequirementAnalysisResult
    readonly citationCheck: CitationCheckResult
    readonly finalArtifactPath: string
    readonly finalMarkdown: string
  }
  | {
    readonly status: 'revoked' | 'uncertain' | 'failed'
    readonly run: FlowRunRecord
    readonly steps: readonly FlowStepRecord[]
    readonly reason: string
  }

/**
 * Build the model-visible Step 1 (`requirement_analysis`) prompt containing pinned versions
 * and the exact serialized Step 0 `snapshot_inventory` JSON so standard Session logs reconstruct
 * every model-visible input even when Step 0 was reused from disk after a restart.
 * @param run - Pinned Flow run record.
 * @param inventory - Verified Step 0 inventory payload.
 * @param reusedInventory - Whether Step 0 came from a committed durable artifact after restart.
 * @returns Prompt text delivered inside a standard `user/message`.
 */
export function buildRequirementAnalysisPrompt(
  run: FlowRunRecord,
  inventory: SnapshotInventoryResult,
  reusedInventory: boolean,
): string {
  return [
    `[agent-flow] workflow=${QINGHE_CHECKLIST_WORKFLOW_ID}@${QINGHE_CHECKLIST_WORKFLOW_VERSION}`,
    `[agent-flow] runId=${run.runId} project=${run.projectCode} snapshotVersion=${run.snapshotVersion}`,
    `[agent-flow] step=requirement_analysis step0ReusedDurableResult=${String(reusedInventory)}`,
    '',
    'User request:',
    run.prompt,
    '',
    'Pinned read-only snapshot inventory (Step 0 verified JSON):',
    '```json',
    JSON.stringify(inventory, null, 2),
    '```',
    '',
    'Produce ONLY a JSON object matching this exact schema (no extra prose):',
    '{"summary":"string","items":[{"id":"string","requirement":"string","status":"present|missing|needs_clarification","notes":"string","citations":[{"path":"relative/file.md","quote":"exact verbatim excerpt from snapshot file"}]}],"missingMaterials":["string"]}',
    'Every checklist item MUST include at least one citation whose path is a relativePath from the pinned snapshot inventory above and whose quote appears verbatim in that file.',
    'Every missingMaterials entry MUST appear verbatim inside a cited excerpt of a missing or needs_clarification item (otherwise leave missingMaterials empty).',
  ].join('\n')
}

/**
 * Parse a structured `RequirementAnalysisResult` from model assistant text (raw JSON or fenced ```json block).
 * @param rawText - Assistant text output.
 * @returns Validated `RequirementAnalysisResult`.
 */
export function parseRequirementAnalysisOutput(rawText: string): RequirementAnalysisResult {
  const trimmed = rawText.trim()
  const fenced = /```(?:json)?\s*([\s\S]*?)```/u.exec(trimmed)
  const candidate = fenced?.[1]?.trim() ?? trimmed
  const start = candidate.indexOf('{')
  const end = candidate.lastIndexOf('}')
  const slice = start >= 0 && end > start ? candidate.slice(start, end + 1) : candidate
  let parsed: unknown
  try {
    parsed = JSON.parse(slice)
  } catch (error) {
    throw new Error(
      `Step requirement_analysis did not return valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  const result = requirementAnalysisResultSchema.parse(parsed)
  const seenIds = new Set<string>()
  for (const item of result.items) {
    if (seenIds.has(item.id)) {
      throw new Error(`Step requirement_analysis returned duplicate checklist item id '${item.id}'`)
    }
    seenIds.add(item.id)
  }
  return result
}

function extractAssistantText(message: AssistantMessage): string {
  return message.content
    .flatMap(block => block.type === 'text' ? [block.text] : [])
    .join('\n')
    .trim()
}

function collectToolPaths(args: unknown): string[] {
  if (typeof args !== 'object' || args === null) return []
  const record = args as Record<string, unknown>
  const paths: string[] = []
  for (const field of PATH_FIELDS) {
    const val = record[field]
    if (typeof val === 'string') paths.push(val)
  }
  for (const listField of PATH_LISTS) {
    const list = record[listField]
    if (!Array.isArray(list)) continue
    for (const item of list) {
      if (typeof item === 'string') paths.push(item)
    }
  }
  return paths
}

/**
 * Runner executing and resuming the fixed 3-step linear Qinghe application checklist Flow.
 */
export class QingheChecklistFlowRunner {
  /**
   * @param ctx - Cordis context (`workflowEngine`, `workingDirectory`, `sessions`, and `tools/pre-execute`).
   * @param store - Monotonic SQLite Flow store.
   * @param authority - Host grant re-verification hook.
   * @param config - Validated deployment limits and executor mode.
   * @param observer - Optional crash-window observer seam.
   * @param now - Optional ISO timestamp clock.
   */
  constructor(
    private readonly ctx: Context,
    private readonly store: AgentFlowStore,
    private readonly authority: FlowAuthorityHooks,
    private readonly config: ChecklistFlowRunnerConfig,
    private readonly observer?: FlowCrashObserver,
    private readonly now: () => string = () => new Date().toISOString(),
  ) {}

  /**
   * Pin a new Qinghe checklist Flow run in SQLite (idempotently reconciling an existing pin) and execute all 3 linear steps.
   * @param input - Pinned task/snapshot metadata and bound `Agent`.
   * @returns Terminal Flow outcome (`completed`, `revoked`, `uncertain`, or `failed`).
   */
  async start(input: StartChecklistFlowInput): Promise<ChecklistFlowOutcome> {
    const runId = input.runId ?? parseFlowRunId(`flow-${randomUUID()}`)
    const pinned: PinnedFlowPaths = {
      projectCode: input.projectCode,
      ...(input.projectTitle !== undefined ? { projectTitle: input.projectTitle } : {}),
      snapshotVersion: input.snapshotVersion,
      snapshotPath: input.snapshotPath,
      guidelinesFile: input.guidelinesFile,
      runOutDir: input.runOutDir,
    }
    const verifiedPaths = await verifyPinnedSnapshot(pinned)
    const sideEffectClasses = input.stepSideEffectClasses
      ?? this.observer?.resolveStepSideEffectClasses?.({ deliveryKey: input.deliveryKey, prompt: input.prompt })
    const { run } = await this.store.ensureRunPinned({
      runId,
      deliveryKey: input.deliveryKey,
      taskId: input.taskId,
      sessionId: input.agent.session.id,
      projectCode: input.projectCode,
      snapshotVersion: input.snapshotVersion,
      snapshotPath: verifiedPaths.snapshotPath,
      guidelinesFile: input.guidelinesFile,
      runOutDir: verifiedPaths.runOutDir,
      personKey: input.personKey,
      prompt: input.prompt,
      stepSideEffectClasses: sideEffectClasses,
    })
    return this.executeFromCurrentStep(run, input.agent, input.promptSource, input.signal, verifiedPaths.projectTitle)
  }

  /**
   * Resume a persisted Qinghe checklist Flow run from its latest monotonic SQLite checkpoint
   * and any committed durable step artifacts on disk. Deterministically reconciles partial SQLite
   * state (missing step rows or stale run cursor) before continuing.
   * @param input - Run identifier and live `Agent` bound to the task session.
   * @returns Terminal Flow outcome (`completed`, `revoked`, `uncertain`, or `failed`).
   */
  async resume(input: ResumeChecklistFlowInput): Promise<ChecklistFlowOutcome> {
    const existing = this.store.getRun(input.runId)
    if (!existing) {
      throw new Error(`Cannot resume unknown flow run '${input.runId}'`)
    }
    if (existing.state === 'completed') {
      return this.loadCompletedOutcome(existing)
    }
    if (existing.state === 'revoked' || existing.state === 'uncertain' || existing.state === 'failed') {
      return {
        status: existing.state,
        run: existing,
        steps: this.store.getSteps(existing.runId),
        reason: existing.failureReason ?? `Flow run already stopped in state '${existing.state}'`,
      }
    }
    const run = await this.store.reconcileRun(input.runId)
    return this.executeFromCurrentStep(run, input.agent, input.promptSource, input.signal)
  }

  /**
   * Load the verified artifacts and rendered Markdown of an already-completed run from disk,
   * cross-checking every artifact against the independent SHA-256 digest and path stored in SQLite.
   * @param run - Completed `FlowRunRecord`.
   * @returns Completed outcome reconstructed from durable step artifacts.
   */
  async loadCompletedOutcome(run: FlowRunRecord): Promise<ChecklistFlowOutcome> {
    const runId = AgentFlowStore.brandedId(run)
    const steps = this.store.getSteps(runId)
    const step0 = this.store.getStep(runId, 0)
    const step1 = this.store.getStep(runId, 1)
    const step2 = this.store.getStep(runId, 2)
    if (!step0?.outputSha256 || !step1?.outputSha256 || !step2?.outputSha256) {
      return { status: 'failed', run, steps, reason: 'Completed run is missing independent SQLite step checkpoint digests' }
    }
    const fp0 = this.step0Fingerprint(run)
    const inv = await readVerifiedStepArtifact({
      runOutDir: run.runOutDir,
      runId,
      snapshotVersion: run.snapshotVersion,
      stepIndex: 0,
      stepId: 'snapshot_inventory',
      inputFingerprint: fp0,
      expectedPayloadSha256: step0.outputSha256,
      expectedArtifactPath: step0.outputArtifactPath,
      payloadSchema: snapshotInventoryResultSchema,
    })
    if (!inv) {
      return { status: 'failed', run, steps, reason: 'Completed run is missing verified Step 0 artifact' }
    }
    const fp1 = this.step1Fingerprint(run, inv.payloadSha256)
    const analysis = await readVerifiedStepArtifact({
      runOutDir: run.runOutDir,
      runId,
      snapshotVersion: run.snapshotVersion,
      stepIndex: 1,
      stepId: 'requirement_analysis',
      inputFingerprint: fp1,
      expectedPayloadSha256: step1.outputSha256,
      expectedArtifactPath: step1.outputArtifactPath,
      payloadSchema: requirementAnalysisResultSchema,
    })
    if (!analysis) {
      return { status: 'failed', run, steps, reason: 'Completed run is missing verified Step 1 artifact' }
    }
    const fp2 = this.step2Fingerprint(run, inv.payloadSha256, analysis.payloadSha256)
    const citations = await readVerifiedStepArtifact({
      runOutDir: run.runOutDir,
      runId,
      snapshotVersion: run.snapshotVersion,
      stepIndex: 2,
      stepId: 'citation_check',
      inputFingerprint: fp2,
      expectedPayloadSha256: step2.outputSha256,
      expectedArtifactPath: step2.outputArtifactPath,
      payloadSchema: citationCheckResultSchema,
    })
    if (!citations) {
      return { status: 'failed', run, steps, reason: 'Completed run is missing verified Step 2 artifact' }
    }
    return {
      status: 'completed',
      run,
      steps,
      inventory: inv.payload,
      analysis: analysis.payload,
      citationCheck: citations.payload,
      finalArtifactPath: run.finalArtifactPath ?? join(run.runOutDir, 'checklist-verified.md'),
      finalMarkdown: citations.payload.renderedMarkdown,
    }
  }

  private async executeFromCurrentStep(
    initialRun: FlowRunRecord,
    agent: Agent,
    promptSource: UserMessage['source'] | undefined,
    signal: AbortSignal | undefined,
    projectTitle?: string | undefined,
  ): Promise<ChecklistFlowOutcome> {
    const runId = AgentFlowStore.brandedId(initialRun)
    let run = await this.store.reconcileRun(runId)
    const disposeToolFence = this.installFlowToolFence(run, agent.session.id)
    try {
      let inventory: SnapshotInventoryResult | undefined
      let inventorySha256: string | undefined
      let step0Reused = false
      let analysis: RequirementAnalysisResult | undefined
      let analysisSha256: string | undefined
      let citationCheck: CitationCheckResult | undefined

      for (const [stepIndex, stepId] of FLOW_STEP_IDS.entries()) {
        signal?.throwIfAborted()
        const grant = await this.authority.checkGrant(run)
        if (!grant.allowed) {
          const stopped = await this.store.markRunStopped(runId, 'revoked', grant.reason, stepIndex)
          return { status: 'revoked', run: stopped.run, steps: this.store.getSteps(runId), reason: grant.reason }
        }

        const pinned: PinnedFlowPaths = {
          projectCode: run.projectCode,
          ...(projectTitle !== undefined ? { projectTitle } : {}),
          snapshotVersion: run.snapshotVersion,
          snapshotPath: run.snapshotPath,
          guidelinesFile: run.guidelinesFile,
          runOutDir: run.runOutDir,
        }
        await verifyPinnedSnapshot(pinned)

        let inputFingerprint: string
        if (stepIndex === 0) {
          inputFingerprint = this.step0Fingerprint(run)
        } else if (stepIndex === 1) {
          if (inventorySha256 === undefined) throw new Error('Step 0 inventory digest is missing before Step 1')
          inputFingerprint = this.step1Fingerprint(run, inventorySha256)
        } else {
          if (inventorySha256 === undefined || analysisSha256 === undefined) {
            throw new Error('Prior step digests are missing before Step 2')
          }
          inputFingerprint = this.step2Fingerprint(run, inventorySha256, analysisSha256)
        }

        const stepRecord = this.store.getStep(runId, stepIndex)
        if (!stepRecord) {
          throw new Error(`Missing step record ${stepIndex} for flow run '${runId}'`)
        }

        if (stepRecord.state === 'completed') {
          if (stepRecord.outputSha256 === null) {
            const missingDigest = `Completed step '${stepId}' is missing its independent SQLite checkpoint digest`
            const stopped = await this.store.markRunStopped(runId, 'failed', missingDigest, stepIndex)
            return { status: 'failed', run: stopped.run, steps: this.store.getSteps(runId), reason: missingDigest }
          }
          const loaded = await this.loadStepArtifact(
            run, runId, stepIndex, stepId, inputFingerprint, stepRecord.outputSha256, stepRecord.outputArtifactPath,
          )
          if (!loaded) {
            const missingReason = `Completed step '${stepId}' artifact is missing on disk`
            const stopped = await this.store.markRunStopped(runId, 'failed', missingReason, stepIndex)
            return { status: 'failed', run: stopped.run, steps: this.store.getSteps(runId), reason: missingReason }
          }
          if (stepIndex === 0) {
            inventory = loaded.payload as SnapshotInventoryResult
            inventorySha256 = loaded.payloadSha256
            step0Reused = stepRecord.reusedDurableResult
          } else if (stepIndex === 1) {
            analysis = loaded.payload as RequirementAnalysisResult
            analysisSha256 = loaded.payloadSha256
          } else {
            citationCheck = loaded.payload as CitationCheckResult
          }
          continue
        }

        if (
          stepRecord.sideEffectClass === 'external_side_effect'
          && (stepRecord.sideEffectState === 'in_flight' || stepRecord.sideEffectState === 'uncertain')
        ) {
          const reason = `Step '${stepId}' has an ambiguous in-flight external side effect; holding in uncertain state without replay`
          const stopped = await this.store.markRunStopped(runId, 'uncertain', reason, stepIndex)
          return { status: 'uncertain', run: stopped.run, steps: this.store.getSteps(runId), reason }
        }

        // Crash window check: if durable step artifact was committed before SQLite checkpoint, reuse without replay.
        const durableExisting = await this.loadStepArtifact(run, runId, stepIndex, stepId, inputFingerprint)
        if (durableExisting) {
          const committed = await this.store.commitStepCompleted({
            runId,
            stepIndex,
            inputFingerprint,
            outputArtifactPath: durableExisting.artifactPath,
            outputSha256: durableExisting.payloadSha256,
            reusedDurableResult: true,
            executorSessionId: durableExisting.executorSessionId,
          })
          run = committed.run
          if (stepIndex === 0) {
            inventory = durableExisting.payload as SnapshotInventoryResult
            inventorySha256 = durableExisting.payloadSha256
            step0Reused = true
          } else if (stepIndex === 1) {
            analysis = durableExisting.payload as RequirementAnalysisResult
            analysisSha256 = durableExisting.payloadSha256
          } else {
            citationCheck = durableExisting.payload as CitationCheckResult
          }
          continue
        }

        // No committed artifact: clean any orphan `.tmp` left by a pre-rename crash, increment attempt, and run.
        await cleanupStepTempFiles(run.runOutDir, stepIndex, stepId)
        const runningStep = await this.store.markStepRunning(runId, stepIndex, inputFingerprint)

        let payload: SnapshotInventoryResult | RequirementAnalysisResult | CitationCheckResult
        let executorSessionId: string | null = null
        if (stepIndex === 0) {
          payload = await buildSnapshotInventory(pinned, this.config)
        } else if (stepIndex === 1) {
          if (!inventory) throw new Error('Step 0 inventory is missing before Step 1')
          const step1Result = await this.runRequirementAnalysisStep(
            run, agent, inventory, step0Reused, promptSource, signal,
          )
          payload = step1Result.analysis
          executorSessionId = step1Result.executorSessionId
        } else {
          if (!inventory || !analysis) throw new Error('Prior step outputs are missing before Step 2')
          payload = await verifyCitations(pinned, inventory, analysis)
        }

        const onBeforeDurableRename = this.observer?.onBeforeDurableRename
        const written = await writeDurableStepArtifact({
          runOutDir: run.runOutDir,
          runId,
          snapshotVersion: run.snapshotVersion,
          stepIndex,
          stepId,
          inputFingerprint,
          executorSessionId,
          payload,
          writtenAt: this.now(),
          ...(onBeforeDurableRename
            ? {
              onBeforeAtomicRename: (tmpPath: string, finalPath: string) => onBeforeDurableRename({
                runId, stepIndex, stepId, attempt: runningStep.attempt, tmpPath, finalPath,
              }),
            }
            : {}),
        })

        await this.observer?.onBeforeCheckpointCommit?.({
          runId, stepIndex, stepId, attempt: runningStep.attempt, artifactPath: written.artifactPath,
        })

        const committed = await this.store.commitStepCompleted({
          runId,
          stepIndex,
          inputFingerprint,
          outputArtifactPath: written.artifactPath,
          outputSha256: written.payloadSha256,
          reusedDurableResult: false,
          executorSessionId,
        })
        run = committed.run
        if (stepIndex === 0) {
          inventory = payload as SnapshotInventoryResult
          inventorySha256 = written.payloadSha256
          step0Reused = false
        } else if (stepIndex === 1) {
          analysis = payload as RequirementAnalysisResult
          analysisSha256 = written.payloadSha256
        } else {
          citationCheck = payload as CitationCheckResult
        }
      }

      if (!inventory || !analysis || !citationCheck) {
        throw new Error('Completed checklist Flow is missing one or more verified step payloads')
      }
      const finalMarkdown = citationCheck.renderedMarkdown
      const finalArtifactPath = await writeFileAtomic(
        run.runOutDir,
        join(run.runOutDir, 'checklist-verified.md'),
        finalMarkdown,
      )
      run = await this.store.markRunCompleted(runId, finalArtifactPath)
      return {
        status: 'completed',
        run,
        steps: this.store.getSteps(runId),
        inventory,
        analysis,
        citationCheck,
        finalArtifactPath,
        finalMarkdown,
      }
    } catch (error) {
      const latest = this.store.getRun(runId)
      const reason = error instanceof Error ? error.message : String(error)
      if (latest && latest.state === 'running') {
        const stopped = await this.store.markRunStopped(runId, 'failed', reason)
        return { status: 'failed', run: stopped.run, steps: this.store.getSteps(runId), reason }
      }
      throw error
    } finally {
      disposeToolFence()
    }
  }

  private async runRequirementAnalysisStep(
    run: FlowRunRecord,
    agent: Agent,
    inventory: SnapshotInventoryResult,
    reusedInventory: boolean,
    promptSource: UserMessage['source'] | undefined,
    signal: AbortSignal | undefined,
  ): Promise<{ readonly analysis: RequirementAnalysisResult; readonly executorSessionId: string }> {
    const promptText = buildRequirementAnalysisPrompt(run, inventory, reusedInventory)
    if (this.config.executor === 'workflow-engine') {
      const engine = this.ctx.get('workflowEngine')
      if (!engine) {
        throw new Error(
          "Configured checklistFlow executor 'workflow-engine' requires WorkflowEngine, but ctx.workflowEngine is unavailable",
        )
      }
      return this.runViaWorkflowEngine(engine, run, agent, promptText, signal)
    }
    return this.runViaAgentSession(agent, promptText, promptSource)
  }

  private async runViaWorkflowEngine(
    engine: WorkflowEngine,
    run: FlowRunRecord,
    parentAgent: Agent,
    promptText: string,
    signal: AbortSignal | undefined,
  ): Promise<{ readonly analysis: RequirementAnalysisResult; readonly executorSessionId: string }> {
    const capturedChildByRunId = new Map<string, string>()
    const disposeStart = this.ctx.on('workflow/agent-start', (runInfo, agentInfo) => {
      capturedChildByRunId.set(runInfo.id, agentInfo.childId)
    })
    const handle = engine.start({
      script: REQUIREMENT_ANALYSIS_WORKFLOW_SCRIPT,
      meta: {
        name: `${QINGHE_CHECKLIST_WORKFLOW_ID}@${QINGHE_CHECKLIST_WORKFLOW_VERSION}`,
        description: `Checklist requirement analysis for project ${run.projectCode} run ${run.runId}`,
        phases: [{ title: 'requirement_analysis' }],
      },
      args: { prompt: promptText },
      parent: parentAgent,
      maxTotalAgents: 1,
      ...(signal ? { signal } : {}),
    })
    try {
      const result = await handle.result
      if (result.stopReason !== 'completed') {
        throw new Error(`WorkflowEngine requirement_analysis ended with ${result.stopReason}: ${result.error ?? 'unknown error'}`)
      }
      const childSessionId = capturedChildByRunId.get(handle.id)
      if (!childSessionId || childSessionId === parentAgent.session.id) {
        throw new Error(`WorkflowEngine run '${handle.id}' completed without an authoritative child session ID`)
      }
      const value = result.value
      const rawOutput = typeof value === 'object' && value !== null && 'output' in value && typeof value.output === 'string'
        ? value.output
        : typeof value === 'string'
          ? value
          : JSON.stringify(value)
      return {
        analysis: parseRequirementAnalysisOutput(rawOutput),
        executorSessionId: childSessionId,
      }
    } finally {
      disposeStart()
      await handle.dispose()
    }
  }

  private async runViaAgentSession(
    agent: Agent,
    promptText: string,
    promptSource: UserMessage['source'] | undefined,
  ): Promise<{ readonly analysis: RequirementAnalysisResult; readonly executorSessionId: string }> {
    let latestAssistant: AssistantMessage | undefined
    const disposeCapture = this.ctx.on('session/event', (session, event) => {
      if (session.id === agent.session.id && event.type === 'assistant/message') {
        latestAssistant = event.data.message
      }
    })
    try {
      agent.followup(createUserMessage({
        content: [{ type: 'text', text: promptText }],
        source: promptSource ?? { kind: 'user' },
      }))
      await agent.whenIdle()
      const sessions = this.ctx.get('sessions')
      if (sessions && sessions.get(agent.session.id)) {
        await sessions.flush(agent.session)
      }
    } finally {
      disposeCapture()
    }
    if (!latestAssistant) {
      throw new Error('Step requirement_analysis produced no assistant/message on the bound Agent session')
    }
    const text = extractAssistantText(latestAssistant)
    return {
      analysis: parseRequirementAnalysisOutput(text),
      executorSessionId: agent.session.id,
    }
  }

  private resolveEffectiveToolCwd(agent: Agent): string | undefined {
    const workingDirectory = this.ctx.get('workingDirectory')
    if (workingDirectory !== undefined) {
      return workingDirectory.get(agent.session)
    }
    return agent.session.header.cwd
  }

  private installFlowToolFence(run: FlowRunRecord, parentSessionId: string): () => void {
    const disposeChildToolRestrict = this.ctx.on('agent/created', ({ agent }) => {
      if (agent.session.header.parentSession !== parentSessionId) return
      const tools = agent.ctx.get('tools')
      if (!tools) return
      const allowed = [...FLOW_ALLOWED_FILE_TOOLS].filter(name => tools.get(name) !== undefined)
      if (allowed.length > 0) tools.restrict({ allow: allowed })
      tools.guard(call => (FLOW_ALLOWED_FILE_TOOLS.has(call.name) ? undefined : `Flow run '${run.runId}' denies tool '${call.name}'`))
    })
    const disposePreExecute = this.ctx.on('tools/pre-execute', async (exec, next) => {
      const sessionId = exec.agent?.session.id
      const parentId = exec.agent?.session.header.parentSession
      const belongsToRun = sessionId === parentSessionId || parentId === parentSessionId
      if (!belongsToRun) return next()
      if (!FLOW_ALLOWED_FILE_TOOLS.has(exec.name)) {
        return { kind: 'deny', reason: `Flow run '${run.runId}' denies tool '${exec.name}'` }
      }
      const requested = collectToolPaths(exec.arguments)
      if (requested.length === 0) {
        return { kind: 'deny', reason: 'Flow file tool call requires an explicit path' }
      }
      const effectiveCwd = exec.agent ? this.resolveEffectiveToolCwd(exec.agent) : undefined
      if (!effectiveCwd) {
        return { kind: 'deny', reason: 'Flow file tool call cannot resolve an effective session working directory' }
      }
      const mode = FILE_WRITE_TOOLS.has(exec.name) ? 'write' : 'read'
      try {
        for (const path of requested) {
          await confineFlowPath(
            {
              snapshotPath: run.snapshotPath,
              runOutDir: run.runOutDir,
              cwd: effectiveCwd,
              protectReservedArtifacts: true,
            },
            path,
            mode,
          )
        }
      } catch (error) {
        if (error instanceof FlowPathDeniedError) {
          return { kind: 'deny', reason: error.message }
        }
        throw error
      }
      return next()
    })
    return () => {
      disposePreExecute()
      disposeChildToolRestrict()
    }
  }

  private step0Fingerprint(run: FlowRunRecord): string {
    return sha256Hex(canonicalJson({
      workflowId: run.workflowId,
      workflowVersion: run.workflowVersion,
      projectCode: run.projectCode,
      snapshotVersion: run.snapshotVersion,
      guidelinesFile: run.guidelinesFile,
      limits: {
        maxSnapshotFiles: this.config.maxSnapshotFiles,
        maxSnapshotFileBytes: this.config.maxSnapshotFileBytes,
        maxExcerptChars: this.config.maxExcerptChars,
      },
    }))
  }

  private step1Fingerprint(run: FlowRunRecord, inventorySha256: string): string {
    return sha256Hex(canonicalJson({
      workflowId: run.workflowId,
      workflowVersion: run.workflowVersion,
      snapshotVersion: run.snapshotVersion,
      prompt: run.prompt,
      inventorySha256,
    }))
  }

  private step2Fingerprint(run: FlowRunRecord, inventorySha256: string, analysisSha256: string): string {
    return sha256Hex(canonicalJson({
      workflowId: run.workflowId,
      workflowVersion: run.workflowVersion,
      snapshotVersion: run.snapshotVersion,
      inventorySha256,
      analysisSha256,
    }))
  }

  private loadStepArtifact(
    run: FlowRunRecord,
    runId: FlowRunId,
    stepIndex: number,
    stepId: FlowStepId,
    inputFingerprint: string,
    expectedPayloadSha256?: string | null,
    expectedArtifactPath?: string | null,
  ): Promise<{
    readonly artifactPath: string
    readonly payloadSha256: string
    readonly executorSessionId: string | null
    readonly payload: SnapshotInventoryResult | RequirementAnalysisResult | CitationCheckResult
  } | undefined> {
    if (stepIndex === 0) {
      return readVerifiedStepArtifact({
        runOutDir: run.runOutDir,
        runId,
        snapshotVersion: run.snapshotVersion,
        stepIndex,
        stepId,
        inputFingerprint,
        expectedPayloadSha256,
        expectedArtifactPath,
        payloadSchema: snapshotInventoryResultSchema,
      })
    }
    if (stepIndex === 1) {
      return readVerifiedStepArtifact({
        runOutDir: run.runOutDir,
        runId,
        snapshotVersion: run.snapshotVersion,
        stepIndex,
        stepId,
        inputFingerprint,
        expectedPayloadSha256,
        expectedArtifactPath,
        payloadSchema: requirementAnalysisResultSchema,
      })
    }
    return readVerifiedStepArtifact({
      runOutDir: run.runOutDir,
      runId,
      snapshotVersion: run.snapshotVersion,
      stepIndex,
      stepId,
      inputFingerprint,
      expectedPayloadSha256,
      expectedArtifactPath,
      payloadSchema: citationCheckResultSchema,
    })
  }
}
