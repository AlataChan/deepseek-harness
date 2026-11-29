/**
 * Cordis plugin schema and service bindings for the versioned Qinghe checklist Flow.
 *
 * @module @deepseek-ai/dsh-experimental-agent-flow/plugin
 */
import { z } from 'zod'
import type { Context } from '@deepseek-ai/cordis'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { AgentFlowStore, agentFlowDomainSpec } from './store.ts'
import {
  QingheChecklistFlowRunner,
  type ChecklistFlowRunnerConfig,
  type FlowAuthorityHooks,
  type FlowCrashObserver,
} from './runner.ts'
import { FLOW_EXECUTOR_MODES } from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    agentFlow?: AgentFlowService
    agentFlowCrashObserver?: FlowCrashObserver
  }
}

/** Validated deployment configuration for the Qinghe checklist Flow. */
export const checklistFlowConfigSchema = z.object({
  enabled: z.boolean().default(false),
  executor: z.enum(FLOW_EXECUTOR_MODES).default('workflow-engine'),
  maxSnapshotFiles: z.number().int().positive().max(1024).default(64),
  maxSnapshotFileBytes: z.number().int().positive().max(10 * 1024 * 1024).default(262_144),
  maxExcerptChars: z.number().int().positive().max(65_536).default(4000),
}).strict()

/** Raw configuration input before Zod defaults. */
export type ChecklistFlowRawConfig = z.input<typeof checklistFlowConfigSchema>

/** Validated configuration output. */
export type ChecklistFlowConfig = z.output<typeof checklistFlowConfigSchema>

/** Cordis service exposing the durable SQLite store and runner factory for Qinghe checklist Flows. */
export interface AgentFlowService {
  readonly store: AgentFlowStore
  readonly config: ChecklistFlowRunnerConfig
  /**
   * Create a bound `QingheChecklistFlowRunner` backed by this service's SQLite store.
   * @param authority - Host grant verification hooks.
   * @param observer - Optional crash-window observer override.
   * @returns Configured runner instance.
   */
  createRunner(authority: FlowAuthorityHooks, observer?: FlowCrashObserver): QingheChecklistFlowRunner
}

/** Cordis plugin name. */
export const name = 'agent-flow'

/** Required Cordis services for the standalone plugin entry. */
export const inject = ['storage']

/** Standalone plugin configuration schema adding an explicit storage backend key. */
export const agentFlowPluginConfigSchema = checklistFlowConfigSchema.extend({
  storageBackend: z.string().min(1),
}).strict()

/** Raw standalone plugin config. */
export type AgentFlowPluginRawConfig = z.input<typeof agentFlowPluginConfigSchema>

/**
 * Mount the `agentFlow` Cordis service over an already-registered SQLite storage backend.
 * @param ctx - Cordis context owning `storage`.
 * @param rawConfig - Validated Flow bounds and storage backend key.
 */
export async function apply(ctx: Context, rawConfig: AgentFlowPluginRawConfig): Promise<void> {
  const parsed = agentFlowPluginConfigSchema.parse(rawConfig)
  if (parsed.enabled && parsed.executor === 'workflow-engine' && !ctx.get('workflowEngine')) {
    throw new Error("Agent flow executor 'workflow-engine' requires the WorkflowEngine service, but ctx.workflowEngine is unavailable")
  }
  const facility = new DomainFacility(ctx, { backend: parsed.storageBackend, routes: {} })
  const domain = await facility.open(agentFlowDomainSpec)
  const store = new AgentFlowStore(domain, undefined, ctx.get('agentFlowCrashObserver'))
  const runnerConfig: ChecklistFlowRunnerConfig = {
    executor: parsed.executor,
    maxSnapshotFiles: parsed.maxSnapshotFiles,
    maxSnapshotFileBytes: parsed.maxSnapshotFileBytes,
    maxExcerptChars: parsed.maxExcerptChars,
  }
  ctx.provide('agentFlow', {
    store,
    config: runnerConfig,
    createRunner(authority: FlowAuthorityHooks, observer?: FlowCrashObserver): QingheChecklistFlowRunner {
      return new QingheChecklistFlowRunner(
        ctx,
        store,
        authority,
        runnerConfig,
        observer ?? ctx.get('agentFlowCrashObserver'),
      )
    },
  })
}
