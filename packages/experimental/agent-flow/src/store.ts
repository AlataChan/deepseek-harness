/**
 * Monotonic SQLite persistence domain and store for versioned Qinghe checklist Flow runs.
 *
 * Enforces forward-only `revision`, `currentStepIndex`, `attempt`, and lifecycle transitions.
 * Terminal run and step states (`completed`, `revoked`, `uncertain`) never reopen or regress.
 *
 * @module @deepseek-ai/dsh-experimental-agent-flow/store
 */
import { defineDomain, domainTable, type Domain, type KvTable } from '@deepseek-ai/dsh-storage-domain'
import {
  FLOW_DOMAIN_NAME,
  FLOW_SCHEMA_VERSION,
  FLOW_STEP_IDS,
  QINGHE_CHECKLIST_WORKFLOW_ID,
  QINGHE_CHECKLIST_WORKFLOW_VERSION,
  FlowStateTransitionError,
  flowRunRecordSchema,
  flowStepRecordSchema,
  parseFlowRunId,
  type FlowRunId,
  type FlowRunRecord,
  type FlowRunState,
  type FlowSideEffectClass,
  type FlowSideEffectState,
  type FlowStepId,
  type FlowStepRecord,
  type FlowStepState,
} from './types.ts'

/** SQLite storage domain declaration for durable Flow runs and step checkpoints. */
export const agentFlowDomainSpec = defineDomain({
  name: FLOW_DOMAIN_NAME,
  version: FLOW_SCHEMA_VERSION,
  tables: {
    runs: domainTable<string, FlowRunRecord>(flowRunRecordSchema),
    steps: domainTable<string, FlowStepRecord>(flowStepRecordSchema),
  },
})

const TERMINAL_RUN_STATES: ReadonlySet<FlowRunState> = new Set(['completed', 'revoked', 'uncertain', 'failed'])
const TERMINAL_STEP_STATES: ReadonlySet<FlowStepState> = new Set(['completed', 'revoked', 'uncertain'])

/** Input required to pin a new Qinghe checklist Flow run before execution begins. */
export interface CreateFlowRunInput {
  readonly runId: FlowRunId
  readonly deliveryKey: string
  readonly taskId: string
  readonly sessionId: string
  readonly projectCode: string
  readonly snapshotVersion: string
  readonly snapshotPath: string
  readonly guidelinesFile: string
  readonly runOutDir: string
  readonly personKey: string
  readonly prompt: string
  readonly stepSideEffectClasses?: Partial<Record<FlowStepId, FlowSideEffectClass>> | undefined
}

/**
 * Compute the deterministic composite step key inside the `steps` table.
 * @param runId - Durable Flow run identifier.
 * @param stepIndex - Zero-based linear step index (`0`, `1`, or `2`).
 * @returns Composite key `${runId}:${stepIndex}`.
 */
export function flowStepKey(runId: string, stepIndex: number): string {
  return `${runId}:${stepIndex}`
}

function defaultSideEffectClass(stepId: FlowStepId): FlowSideEffectClass {
  switch (stepId) {
    case 'snapshot_inventory': return 'read_only'
    case 'requirement_analysis': return 'idempotent_local'
    case 'citation_check': return 'idempotent_local'
  }
}

/** Optional SQLite write-boundary failpoints for crash-window testing and Linux qualification. */
export interface FlowStoreFailpoints {
  /** Fired strictly after `runs.put` commits and before the 3 initial `steps.put` rows are written. */
  readonly onAfterRunRowWritten?: (event: { readonly runId: FlowRunId }) => Promise<void> | void
  /** Fired strictly after `steps.put` commits `completed` and before `runs.put` advances `currentStepIndex`. */
  readonly onAfterStepCompletedBeforeCursorAdvance?: (event: {
    readonly runId: FlowRunId
    readonly stepIndex: number
  }) => Promise<void> | void
}

/**
 * Serialized SQLite store for Qinghe checklist Flow runs and monotonic step checkpoints.
 */
export class AgentFlowStore {
  private chain: Promise<unknown> = Promise.resolve()
  private readonly runs: KvTable<string, FlowRunRecord>
  private readonly steps: KvTable<string, FlowStepRecord>

  /**
   * @param domain - Opened `agent_flow` SQLite storage domain.
   * @param now - Optional clock function for deterministic testing.
   * @param failpoints - Optional SQLite write-boundary failpoints for crash-recovery verification.
   */
  constructor(
    domain: Domain<typeof agentFlowDomainSpec>,
    private readonly now: () => string = () => new Date().toISOString(),
    private readonly failpoints?: FlowStoreFailpoints,
  ) {
    this.runs = domain.table('runs')
    this.steps = domain.table('steps')
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.chain.then(operation, operation)
    this.chain = next.then(() => undefined, () => undefined)
    return next
  }

  /**
   * Pin a new run and all three linear step records in SQLite before any step executes.
   * Rejects duplicate `runId` or `deliveryKey` conflicts rather than overwriting state.
   * @param input - Pinned workflow, snapshot, and private output directory metadata.
   * @returns Persisted `FlowRunRecord` and its 3 initial `FlowStepRecord`s.
   */
  createRun(input: CreateFlowRunInput): Promise<{
    readonly run: FlowRunRecord
    readonly steps: readonly FlowStepRecord[]
  }> {
    return this.serialize(async () => {
      const existing = this.runs.get(input.runId)
      if (existing) {
        throw new FlowStateTransitionError(`Flow run '${input.runId}' already exists`)
      }
      const existingDelivery = this.findByDeliveryKey(input.deliveryKey)
      if (existingDelivery) {
        throw new FlowStateTransitionError(`Delivery '${input.deliveryKey}' already owns flow run '${existingDelivery.runId}'`)
      }
      const timestamp = this.now()
      const run: FlowRunRecord = flowRunRecordSchema.parse({
        schemaVersion: FLOW_SCHEMA_VERSION,
        runId: input.runId,
        deliveryKey: input.deliveryKey,
        taskId: input.taskId,
        sessionId: input.sessionId,
        workflowId: QINGHE_CHECKLIST_WORKFLOW_ID,
        workflowVersion: QINGHE_CHECKLIST_WORKFLOW_VERSION,
        projectCode: input.projectCode,
        snapshotVersion: input.snapshotVersion,
        snapshotPath: input.snapshotPath,
        guidelinesFile: input.guidelinesFile,
        runOutDir: input.runOutDir,
        personKey: input.personKey,
        prompt: input.prompt,
        state: 'running',
        currentStepIndex: 0,
        revision: 1,
        finalArtifactPath: null,
        failureReason: null,
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      await this.runs.put(run.runId, run)
      await this.failpoints?.onAfterRunRowWritten?.({ runId: input.runId })
      const createdSteps = await this.ensureStepRowsInternal(run, input.stepSideEffectClasses, timestamp)
      return { run, steps: createdSteps }
    })
  }

  /**
   * Idempotently pin a Flow run for `input.deliveryKey` (or reconcile and return an already-pinned run).
   * Prevents duplicate runs if a crash occurred between run pinning and receipt persistence.
   * @param input - Pinned workflow, snapshot, and private output directory metadata.
   * @returns Reconciled `FlowRunRecord` and whether a new run was created.
   */
  ensureRunPinned(input: CreateFlowRunInput): Promise<{ readonly run: FlowRunRecord; readonly created: boolean }> {
    return this.serialize(async () => {
      const existing = this.findByDeliveryKey(input.deliveryKey) ?? this.runs.get(input.runId)
      if (existing) {
        if (
          existing.deliveryKey !== input.deliveryKey
          || existing.projectCode !== input.projectCode
          || existing.snapshotVersion !== input.snapshotVersion
        ) {
          throw new FlowStateTransitionError(`Conflicting pinned flow run identity for '${input.deliveryKey}'`)
        }
        const reconciled = await this.reconcileRunInternal(existing, input.stepSideEffectClasses)
        return { run: reconciled, created: false }
      }
      const timestamp = this.now()
      const run: FlowRunRecord = flowRunRecordSchema.parse({
        schemaVersion: FLOW_SCHEMA_VERSION,
        runId: input.runId,
        deliveryKey: input.deliveryKey,
        taskId: input.taskId,
        sessionId: input.sessionId,
        workflowId: QINGHE_CHECKLIST_WORKFLOW_ID,
        workflowVersion: QINGHE_CHECKLIST_WORKFLOW_VERSION,
        projectCode: input.projectCode,
        snapshotVersion: input.snapshotVersion,
        snapshotPath: input.snapshotPath,
        guidelinesFile: input.guidelinesFile,
        runOutDir: input.runOutDir,
        personKey: input.personKey,
        prompt: input.prompt,
        state: 'running',
        currentStepIndex: 0,
        revision: 1,
        finalArtifactPath: null,
        failureReason: null,
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      await this.runs.put(run.runId, run)
      await this.failpoints?.onAfterRunRowWritten?.({ runId: input.runId })
      await this.ensureStepRowsInternal(run, input.stepSideEffectClasses, timestamp)
      return { run, created: true }
    })
  }

  /**
   * Deterministically and idempotently reconcile partial SQLite state for one run after an abrupt crash:
   * 1. Materializes any missing initial `pending` step rows if the process died between `runs.put` and `steps.put`.
   * 2. Advances a stale `currentStepIndex` monotonically past already-`completed` step rows if the process
   *    died between `steps.put(completed)` and `runs.put(currentStepIndex + 1)`, without re-executing steps.
   * @param runId - Durable Flow run identifier.
   * @returns Reconciled run record.
   */
  reconcileRun(runId: FlowRunId): Promise<FlowRunRecord> {
    return this.serialize(async () => {
      const run = this.requireRun(runId)
      return this.reconcileRunInternal(run)
    })
  }

  /**
   * Deterministically reconcile all non-terminal `running` Flow runs in SQLite on startup.
   * @returns Reconciled non-terminal runs ordered by creation timestamp.
   */
  reconcileAll(): Promise<readonly FlowRunRecord[]> {
    return this.serialize(async () => {
      const running = this.listResumableRuns()
      const reconciled: FlowRunRecord[] = []
      for (const run of running) {
        reconciled.push(await this.reconcileRunInternal(run))
      }
      return reconciled
    })
  }

  private async ensureStepRowsInternal(
    run: FlowRunRecord,
    stepSideEffectClasses?: Partial<Record<FlowStepId, FlowSideEffectClass>>,
    timestamp: string = this.now(),
  ): Promise<readonly FlowStepRecord[]> {
    const result: FlowStepRecord[] = []
    for (const [index, stepId] of FLOW_STEP_IDS.entries()) {
      const key = flowStepKey(run.runId, index)
      const existing = this.steps.get(key)
      if (existing) {
        result.push(existing)
        continue
      }
      const step: FlowStepRecord = flowStepRecordSchema.parse({
        schemaVersion: FLOW_SCHEMA_VERSION,
        runId: run.runId,
        stepIndex: index,
        stepId,
        state: 'pending',
        attempt: 0,
        sideEffectClass: stepSideEffectClasses?.[stepId] ?? defaultSideEffectClass(stepId),
        sideEffectState: 'none',
        inputFingerprint: null,
        outputArtifactPath: null,
        outputSha256: null,
        reusedDurableResult: false,
        executorSessionId: null,
        revision: 1,
        startedAt: null,
        completedAt: null,
        updatedAt: timestamp,
        error: null,
      })
      await this.steps.put(key, step)
      result.push(step)
    }
    return result
  }

  private async reconcileRunInternal(
    run: FlowRunRecord,
    stepSideEffectClasses?: Partial<Record<FlowStepId, FlowSideEffectClass>>,
  ): Promise<FlowRunRecord> {
    if (TERMINAL_RUN_STATES.has(run.state)) return run
    await this.ensureStepRowsInternal(run, stepSideEffectClasses, run.createdAt)
    let targetIndex = run.currentStepIndex
    while (targetIndex < FLOW_STEP_IDS.length) {
      const step = this.steps.get(flowStepKey(run.runId, targetIndex))
      if (step?.state !== 'completed') break
      targetIndex += 1
    }
    if (targetIndex === run.currentStepIndex) return run
    const advanced: FlowRunRecord = flowRunRecordSchema.parse({
      ...run,
      currentStepIndex: targetIndex,
      revision: run.revision + 1,
      updatedAt: this.now(),
    })
    await this.runs.put(run.runId, advanced)
    return advanced
  }

  /**
   * Look up a persisted Flow run by branded `FlowRunId`.
   * @param runId - Run identifier.
   * @returns Stored run record or `undefined`.
   */
  getRun(runId: FlowRunId | string): FlowRunRecord | undefined {
    return this.runs.get(runId)
  }

  /**
   * Look up the persisted Flow run owned by a canonical IM delivery key.
   * @param deliveryKey - Canonical ingress delivery key.
   * @returns Matching run record or `undefined`.
   */
  findByDeliveryKey(deliveryKey: string): FlowRunRecord | undefined {
    for (const [, run] of this.runs.entries()) {
      if (run.deliveryKey === deliveryKey) return run
    }
    return undefined
  }

  /**
   * Look up the latest Flow run bound to an execution Session ID (preferring any active `running` run).
   * @param sessionId - Parent task Session ID.
   * @returns Matching run record or `undefined`.
   */
  findBySessionId(sessionId: string): FlowRunRecord | undefined {
    let latest: FlowRunRecord | undefined
    for (const [, run] of this.runs.entries()) {
      if (run.sessionId !== sessionId) continue
      if (run.state === 'running') return run
      if (latest === undefined || run.updatedAt > latest.updatedAt) latest = run
    }
    return latest
  }

  /**
   * List all persisted runs currently in non-terminal `running` state.
   * @returns Non-terminal runs ordered by creation timestamp.
   */
  listResumableRuns(): readonly FlowRunRecord[] {
    return [...this.runs.entries()]
      .map(([, run]) => run)
      .filter(run => run.state === 'running')
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  }

  /**
   * Read all three linear step records for a run in index order.
   * @param runId - Run identifier.
   * @returns Ordered step records.
   */
  getSteps(runId: FlowRunId | string): readonly FlowStepRecord[] {
    const result: FlowStepRecord[] = []
    for (let index = 0; index < FLOW_STEP_IDS.length; index += 1) {
      const step = this.steps.get(flowStepKey(runId, index))
      if (step) result.push(step)
    }
    return result
  }

  /**
   * Read one step checkpoint record.
   * @param runId - Run identifier.
   * @param stepIndex - Step index (`0`, `1`, or `2`).
   * @returns Stored step record or `undefined`.
   */
  getStep(runId: FlowRunId | string, stepIndex: number): FlowStepRecord | undefined {
    return this.steps.get(flowStepKey(runId, stepIndex))
  }

  /**
   * Begin or retry a step, monotonically incrementing `attempt` and `revision`.
   * Fails closed if the run or step is already terminal or out of order.
   * @param runId - Run identifier.
   * @param stepIndex - Linear step index (`0`, `1`, or `2`).
   * @param inputFingerprint - SHA-256 fingerprint of pinned inputs for this step.
   * @param sideEffectState - Optional side-effect state (`'in_flight'` for external side effects).
   * @returns Updated step record.
   */
  markStepRunning(
    runId: FlowRunId,
    stepIndex: number,
    inputFingerprint: string,
    sideEffectState?: FlowSideEffectState,
  ): Promise<FlowStepRecord> {
    return this.serialize(async () => {
      const run = this.requireRun(runId)
      if (TERMINAL_RUN_STATES.has(run.state)) {
        throw new FlowStateTransitionError(`Cannot start step ${stepIndex}: run '${runId}' is terminal (${run.state})`)
      }
      if (stepIndex !== run.currentStepIndex) {
        throw new FlowStateTransitionError(
          `Cannot start step ${stepIndex}: run '${runId}' expects step ${run.currentStepIndex}`,
        )
      }
      const step = this.requireStep(runId, stepIndex)
      if (TERMINAL_STEP_STATES.has(step.state)) {
        throw new FlowStateTransitionError(`Cannot reopen terminal step ${step.stepId} (${step.state})`)
      }
      const timestamp = this.now()
      const updated: FlowStepRecord = flowStepRecordSchema.parse({
        ...step,
        state: 'running',
        attempt: step.attempt + 1,
        sideEffectState: sideEffectState ?? (step.sideEffectClass === 'external_side_effect' ? 'in_flight' : step.sideEffectState),
        inputFingerprint,
        revision: step.revision + 1,
        startedAt: step.startedAt ?? timestamp,
        updatedAt: timestamp,
        error: null,
      })
      await this.steps.put(flowStepKey(runId, stepIndex), updated)
      return updated
    })
  }

  /**
   * Commit a completed step checkpoint and advance `run.currentStepIndex` monotonically by 1.
   * @param options - Step completion metadata, committed artifact path, and reuse flag.
   * @returns Updated run and step records.
   */
  commitStepCompleted(options: {
    readonly runId: FlowRunId
    readonly stepIndex: number
    readonly inputFingerprint: string
    readonly outputArtifactPath: string
    readonly outputSha256: string
    readonly reusedDurableResult: boolean
    readonly executorSessionId: string | null
  }): Promise<{ readonly run: FlowRunRecord; readonly step: FlowStepRecord }> {
    return this.serialize(async () => {
      const run = this.requireRun(options.runId)
      if (TERMINAL_RUN_STATES.has(run.state)) {
        throw new FlowStateTransitionError(`Cannot commit step ${options.stepIndex}: run '${options.runId}' is terminal (${run.state})`)
      }
      if (options.stepIndex !== run.currentStepIndex) {
        throw new FlowStateTransitionError(
          `Non-monotonic step commit: expected step ${run.currentStepIndex}, received ${options.stepIndex}`,
        )
      }
      const step = this.requireStep(options.runId, options.stepIndex)
      if (TERMINAL_STEP_STATES.has(step.state)) {
        throw new FlowStateTransitionError(`Cannot re-commit terminal step ${step.stepId} (${step.state})`)
      }
      const timestamp = this.now()
      const nextStep: FlowStepRecord = flowStepRecordSchema.parse({
        ...step,
        state: 'completed',
        attempt: Math.max(step.attempt, 1),
        sideEffectState: step.sideEffectClass === 'external_side_effect' ? 'committed' : step.sideEffectState,
        inputFingerprint: options.inputFingerprint,
        outputArtifactPath: options.outputArtifactPath,
        outputSha256: options.outputSha256,
        reusedDurableResult: options.reusedDurableResult,
        executorSessionId: options.executorSessionId,
        revision: step.revision + 1,
        startedAt: step.startedAt ?? timestamp,
        completedAt: timestamp,
        updatedAt: timestamp,
        error: null,
      })
      const nextRun: FlowRunRecord = flowRunRecordSchema.parse({
        ...run,
        currentStepIndex: run.currentStepIndex + 1,
        revision: run.revision + 1,
        updatedAt: timestamp,
      })
      await this.steps.put(flowStepKey(options.runId, options.stepIndex), nextStep)
      await this.failpoints?.onAfterStepCompletedBeforeCursorAdvance?.({
        runId: options.runId,
        stepIndex: options.stepIndex,
      })
      await this.runs.put(options.runId, nextRun)
      return { run: nextRun, step: nextStep }
    })
  }

  /**
   * Transition a run to terminal `completed` once all 3 linear steps are committed.
   * @param runId - Run identifier.
   * @param finalArtifactPath - Committed final verified checklist Markdown path in `runOutDir`.
   * @returns Terminal run record.
   */
  markRunCompleted(runId: FlowRunId, finalArtifactPath: string): Promise<FlowRunRecord> {
    return this.serialize(async () => {
      const run = this.requireRun(runId)
      if (TERMINAL_RUN_STATES.has(run.state)) {
        throw new FlowStateTransitionError(`Run '${runId}' is already terminal (${run.state})`)
      }
      if (run.currentStepIndex !== FLOW_STEP_IDS.length) {
        throw new FlowStateTransitionError(
          `Cannot complete run '${runId}' at step ${run.currentStepIndex}/${FLOW_STEP_IDS.length}`,
        )
      }
      const timestamp = this.now()
      const updated: FlowRunRecord = flowRunRecordSchema.parse({
        ...run,
        state: 'completed',
        finalArtifactPath,
        failureReason: null,
        revision: run.revision + 1,
        updatedAt: timestamp,
      })
      await this.runs.put(runId, updated)
      return updated
    })
  }

  /**
   * Transition a run and its current step into a terminal stop state (`revoked`, `uncertain`, or `failed`).
   * Never reopens or overwrites an already-terminal run.
   * @param runId - Run identifier.
   * @param state - Terminal failure/stop state.
   * @param reason - Concrete diagnostic reason.
   * @param stepIndex - Optional active step index to mark with the same stop state.
   * @returns Updated run record and optional updated step record.
   */
  markRunStopped(
    runId: FlowRunId,
    state: 'revoked' | 'uncertain' | 'failed',
    reason: string,
    stepIndex?: number,
  ): Promise<{ readonly run: FlowRunRecord; readonly step?: FlowStepRecord }> {
    return this.serialize(async () => {
      const run = this.requireRun(runId)
      if (TERMINAL_RUN_STATES.has(run.state)) {
        throw new FlowStateTransitionError(`Run '${runId}' is already terminal (${run.state})`)
      }
      const timestamp = this.now()
      let updatedStep: FlowStepRecord | undefined
      const targetIndex = stepIndex ?? (run.currentStepIndex < FLOW_STEP_IDS.length ? run.currentStepIndex : undefined)
      if (targetIndex !== undefined) {
        const step = this.requireStep(runId, targetIndex)
        if (!TERMINAL_STEP_STATES.has(step.state)) {
          updatedStep = flowStepRecordSchema.parse({
            ...step,
            state,
            sideEffectState: state === 'uncertain' ? 'uncertain' : step.sideEffectState,
            revision: step.revision + 1,
            updatedAt: timestamp,
            error: reason,
          })
          await this.steps.put(flowStepKey(runId, targetIndex), updatedStep)
        }
      }
      const updatedRun: FlowRunRecord = flowRunRecordSchema.parse({
        ...run,
        state,
        failureReason: reason,
        revision: run.revision + 1,
        updatedAt: timestamp,
      })
      await this.runs.put(runId, updatedRun)
      return { run: updatedRun, ...(updatedStep !== undefined ? { step: updatedStep } : {}) }
    })
  }

  /**
   * Assert that a proposed run update obeys monotonic `revision` and `currentStepIndex` rules.
   * Exposed for persistence invariant verification tests.
   * @param current - Existing persisted run record.
   * @param proposed - Candidate next run record.
   */
  static assertMonotonicRunUpdate(current: FlowRunRecord, proposed: FlowRunRecord): void {
    if (proposed.revision <= current.revision) {
      throw new FlowStateTransitionError('Flow run revision must strictly increase')
    }
    if (proposed.currentStepIndex < current.currentStepIndex) {
      throw new FlowStateTransitionError('Flow currentStepIndex must never decrease')
    }
    if (TERMINAL_RUN_STATES.has(current.state)) {
      throw new FlowStateTransitionError(`Terminal flow run (${current.state}) cannot transition to ${proposed.state}`)
    }
  }

  /**
   * Parse and return the branded `FlowRunId` of a persisted run record.
   * @param run - Persisted run record.
   * @returns Branded `FlowRunId`.
   */
  static brandedId(run: FlowRunRecord): FlowRunId {
    return parseFlowRunId(run.runId)
  }

  private requireRun(runId: string): FlowRunRecord {
    const run = this.runs.get(runId)
    if (!run) throw new FlowStateTransitionError(`Unknown flow run '${runId}'`)
    return run
  }

  private requireStep(runId: string, stepIndex: number): FlowStepRecord {
    const step = this.steps.get(flowStepKey(runId, stepIndex))
    if (!step) throw new FlowStateTransitionError(`Unknown flow step '${runId}:${stepIndex}'`)
    return step
  }
}
