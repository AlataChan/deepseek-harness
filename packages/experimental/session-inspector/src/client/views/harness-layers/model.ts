/**
 * Pure and observable five-layer (+ Execution Host) diagnostic summary projected
 * from the Session's loaded event window without modifying Session data or exposing secrets.
 */

import type { SessionEventLikeEntry, SessionEventSource, SessionEventWindow } from '@deepseek-ai/dsh-api-session-controller/client'
import { createSnapshotStore, type ObservableSnapshot } from '@deepseek-ai/dsh-client-store'

/** Canonical five concentric harness layers plus the outer Execution Host ring. */
export type HarnessLayerId = 'prompt' | 'context' | 'harness' | 'loop' | 'graph' | 'host'

/** Canonical six stages of one Agent Loop turn. */
export type LoopStageId = 'build_prompt' | 'call_model' | 'approve' | 'run_tool' | 'check' | 'answer'

/** Ordered five inner layers (1..5). */
export const HARNESS_LAYER_ORDER: readonly Exclude<HarnessLayerId, 'host'>[] = [
  'prompt',
  'context',
  'harness',
  'loop',
  'graph',
]

/** Ordered six per-turn loop stages. */
export const LOOP_STAGE_ORDER: readonly LoopStageId[] = [
  'build_prompt',
  'call_model',
  'approve',
  'run_tool',
  'check',
  'answer',
]

/** Sanitized summary for one harness layer or the outer Execution Host ring. */
export interface HarnessLayerMetrics {
  readonly id: HarnessLayerId
  readonly count: number
  readonly active: boolean
  readonly recentSignals: readonly string[]
}

/** Observed activity for one stage of the Agent Loop turn pipeline. */
export interface LoopStageMetrics {
  readonly id: LoopStageId
  readonly count: number
  readonly status: 'idle' | 'seen' | 'active'
}

/** Complete sanitized five-layer (+ Host) snapshot for the loaded Session window. */
export interface HarnessLayersSummary {
  readonly totalEvents: number
  readonly hasOlder: boolean
  readonly turnCount: number
  readonly stepCount: number
  readonly toolCallCount: number
  readonly approvalCount: number
  readonly currentTurn: number | null
  readonly currentStep: number | null
  readonly activeStage: LoopStageId | null
  readonly host: HarnessLayerMetrics
  readonly layers: readonly HarnessLayerMetrics[]
  readonly stages: readonly LoopStageMetrics[]
}

const MAX_RECENT_SIGNALS = 4
const SECRET_FRAGMENT = /(?:sk-[a-z0-9_-]{8,}|cli_[a-z0-9]{8,}|Bearer\s+\S+|secret|token|password|apikey)/iu

function safeSignalToken(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length === 0 || SECRET_FRAGMENT.test(trimmed)) return '[redacted]'
  return trimmed.length > 48 ? `${trimmed.slice(0, 45)}...` : trimmed
}

function readNumberField(data: unknown, key: string): number | undefined {
  if (typeof data !== 'object' || data === null || !(key in data)) return undefined
  const value = (data as Record<string, unknown>)[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function readStringField(data: unknown, key: string): string | undefined {
  if (typeof data !== 'object' || data === null || !(key in data)) return undefined
  const value = (data as Record<string, unknown>)[key]
  return typeof value === 'string' ? value : undefined
}

/**
 * Classify one Session event type into one of the five concentric harness layers
 * or the outer Execution Host ring.
 *
 * @param eventType - Raw Session event type discriminator.
 * @returns Layer identifier owning this event.
 */
export function classifyEventLayer(eventType: string): HarnessLayerId {
  if (
    eventType === 'user/message'
    || eventType.startsWith('system-prompt/')
    || eventType.startsWith('instructions/')
    || eventType.startsWith('skill/')
    || eventType.startsWith('preset/')
  ) {
    return 'prompt'
  }
  if (
    eventType.startsWith('context/')
    || eventType.startsWith('compaction/')
    || eventType.startsWith('working-directory/')
    || eventType.startsWith('file-reference/')
    || eventType.startsWith('memory/')
    || eventType.startsWith('recall/')
    || eventType.startsWith('attachment/')
  ) {
    return 'context'
  }
  if (
    eventType.startsWith('tool/')
    || eventType.startsWith('approval/')
    || eventType.startsWith('user-question/')
    || eventType.startsWith('question/')
    || eventType.startsWith('guard/')
    || eventType.startsWith('sandbox/')
    || eventType.startsWith('deliverable/')
    || eventType.startsWith('permission/')
  ) {
    return 'harness'
  }
  if (
    eventType.startsWith('turn/')
    || eventType.startsWith('step/')
    || eventType.startsWith('assistant/')
    || eventType.startsWith('llm/')
    || eventType.startsWith('retry/')
    || eventType.startsWith('reasoning/')
  ) {
    return 'loop'
  }
  if (
    eventType.startsWith('workflow/')
    || eventType.startsWith('flow/')
    || eventType.startsWith('subagent/')
    || eventType.startsWith('team/')
    || eventType.startsWith('agent-team/')
    || eventType.startsWith('schedule/')
  ) {
    return 'graph'
  }
  return 'host'
}

function classifyLoopStage(entry: SessionEventLikeEntry): LoopStageId | undefined {
  if (entry.type === 'transient') return 'call_model'
  const type = entry.event.type
  if (type === 'turn/start' || type === 'user/message' || type.startsWith('system-prompt/')) return 'build_prompt'
  if (type === 'step/start' || type === 'assistant/attempt' || type.startsWith('llm/')) return 'call_model'
  if (type.startsWith('approval/') || type.startsWith('user-question/') || type.startsWith('question/')) return 'approve'
  if (type === 'tool/call') return 'run_tool'
  if (type === 'tool/result' || type === 'step/end' || type.startsWith('guard/')) return 'check'
  if (type === 'assistant/message' || type === 'turn/end') return 'answer'
  return undefined
}

function sanitizeEventSignal(entry: SessionEventLikeEntry): string {
  const type = safeSignalToken(entry.event.type)
  const data = entry.event.data
  const turn = readNumberField(data, 'turn')
  const step = readNumberField(data, 'step')
  const toolName = readStringField(data, 'name') ?? readStringField(data, 'toolName')
  if (type === 'tool/call' || type === 'tool/result') {
    return toolName ? `${type} (${safeSignalToken(toolName)})` : type
  }
  if (type === 'user/message' && typeof data === 'object' && 'source' in data) {
    const source = (data as Record<string, unknown>).source
    const kind = readStringField(source, 'kind')
    if (kind) return `${type} [${safeSignalToken(kind)}]`
  }
  if (turn !== undefined && step !== undefined) return `${type} #T${turn}/S${step}`
  if (turn !== undefined) return `${type} #T${turn}`
  return type
}

/**
 * Derive a pure, secret-free five-layer (+ Execution Host) summary from a Session event window.
 *
 * @param window - Loaded Session event window.
 * @returns Structured layer counts, sanitized recent signals, and per-turn loop stage progress.
 */
export function summarizeHarnessLayers(window: SessionEventWindow): HarnessLayersSummary {
  const counts: Record<HarnessLayerId, number> = {
    prompt: 0,
    context: 0,
    harness: 0,
    loop: 0,
    graph: 0,
    host: 0,
  }
  const signals: Record<HarnessLayerId, string[]> = {
    prompt: [],
    context: [],
    harness: [],
    loop: [],
    graph: [],
    host: [],
  }
  const stageCounts: Record<LoopStageId, number> = {
    build_prompt: 0,
    call_model: 0,
    approve: 0,
    run_tool: 0,
    check: 0,
    answer: 0,
  }

  let turnCount = 0
  let stepCount = 0
  let toolCallCount = 0
  let approvalCount = 0
  let currentTurn: number | null = null
  let currentStep: number | null = null
  let activeStage: LoopStageId | null = null
  let lastLayer: HarnessLayerId | null = null

  for (const entry of window.entries) {
    const type = entry.event.type
    const layer = entry.type === 'transient' ? 'loop' : classifyEventLayer(type)
    counts[layer] += 1
    lastLayer = layer

    const signal = sanitizeEventSignal(entry)
    const bucket = signals[layer]
    bucket.push(signal)
    if (bucket.length > MAX_RECENT_SIGNALS) bucket.shift()

    const turn = readNumberField(entry.event.data, 'turn')
    const step = readNumberField(entry.event.data, 'step')
    if (turn !== undefined) currentTurn = turn
    if (step !== undefined) currentStep = step

    if (type === 'turn/start') turnCount += 1
    if (type === 'step/start') stepCount += 1
    if (type === 'tool/call') toolCallCount += 1
    if (type.startsWith('approval/') || type.startsWith('user-question/') || type.startsWith('question/')) {
      approvalCount += 1
    }

    const stage = classifyLoopStage(entry)
    if (stage !== undefined) {
      stageCounts[stage] += 1
      activeStage = stage
    }
  }

  const layers: HarnessLayerMetrics[] = HARNESS_LAYER_ORDER.map(id => ({
    id,
    count: counts[id],
    active: lastLayer === id || counts[id] > 0,
    recentSignals: [...signals[id]].reverse(),
  }))

  const host: HarnessLayerMetrics = {
    id: 'host',
    count: counts.host,
    active: window.entries.length > 0,
    recentSignals: [...signals.host].reverse(),
  }

  const stages: LoopStageMetrics[] = LOOP_STAGE_ORDER.map(id => ({
    id,
    count: stageCounts[id],
    status: activeStage === id ? 'active' : stageCounts[id] > 0 ? 'seen' : 'idle',
  }))

  return {
    totalEvents: window.entries.length,
    hasOlder: window.hasMore,
    turnCount,
    stepCount,
    toolCallCount,
    approvalCount,
    currentTurn,
    currentStep,
    activeStage,
    host,
    layers,
    stages,
  }
}

/** Lazy observable model updating the five-layer summary only while observed. */
export class HarnessLayersModel implements ObservableSnapshot<HarnessLayersSummary> {
  private readonly store: ReturnType<typeof createSnapshotStore<HarnessLayersSummary>>
  private subscribers = 0
  private disconnect: (() => void) | undefined
  private revision = -1

  /** @param source - Existing Session event source shared with SessionLogModel. */
  constructor(private readonly source: SessionEventSource) {
    this.store = createSnapshotStore(summarizeHarnessLayers(source.getSnapshot()))
    this.revision = source.getSnapshot().revision
  }

  /** @returns Latest sanitized five-layer summary snapshot. */
  getSnapshot = (): HarnessLayersSummary => this.store.getSnapshot()

  /** @param listener - Change callback. @returns Subscription disposer. */
  subscribe = (listener: () => void): (() => void) => {
    const stop = this.store.subscribe(listener)
    if (this.subscribers++ === 0) {
      this.disconnect = this.source.subscribe(() => { this.refresh() })
      this.refresh()
    }
    return () => {
      stop()
      if (--this.subscribers === 0) {
        this.disconnect?.()
        this.disconnect = undefined
      }
    }
  }

  private refresh(): void {
    const next = this.source.getSnapshot()
    if (next.revision === this.revision) return
    this.revision = next.revision
    this.store.set(summarizeHarnessLayers(next))
  }
}
