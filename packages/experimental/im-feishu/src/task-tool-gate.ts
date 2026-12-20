/**
 * Tool gate for one pinned task. Shell, connectors, attachment ingestion, patch and search stay denied.
 * Read, write and edit must resolve inside the pinned snapshot or the private draft.
 * @module @deepseek-ai/dsh-experimental-im-feishu/task-tool-gate
 */
import { confineTaskPath, type PinnedTaskPaths } from './project-publication.ts'
import { TaskAdmissionError } from './person-identity.ts'
import { PROJECT_MATERIAL_TOOLS } from './project-material.ts'

export { PROJECT_MATERIAL_TOOLS } from './project-material.ts'

const WRITE_TOOLS = new Set(['write', 'edit'])
const FILE_TOOLS = new Set(['read', 'write', 'edit'])
const TEAM_LEAD_COORDINATION_TOOLS = new Set([
  'send_message', 'list_agents', 'wait_agent', 'interrupt_agent',
  'team_task_create', 'team_task_list', 'team_task_get', 'team_task_update',
])
const TEAM_SEAT_COORDINATION_TOOLS = new Set([
  'send_message', 'list_agents', 'wait_agent',
  'team_task_list', 'team_task_get', 'team_task_update',
])
const PATH_FIELDS = ['file_path', 'path', 'target_file'] as const
const PATH_LISTS = ['paths', 'files'] as const

/** Exact least-privilege tool allowlist for Stage 1 private assistant sessions. */
export const PRIVATE_PILOT_TOOLS = ['ask_user_question', 'read', 'write', 'edit'] as const
/** Optional public web tools that require explicit manifest v3 grants and never belong to default ceilings. */
export const OPTIONAL_WEB_TOOLS = ['web_search', 'web_fetch'] as const
/** Model-facing named tool for reading one configured Feishu Base record with field projection. */
export const FEISHU_BASE_GET_RECORD_TOOL = 'feishu_base_get_record'
/** Model-facing named tool for preparing a controlled single-field Feishu Base record update. */
export const FEISHU_BASE_PREPARE_RECORD_UPDATE_TOOL = 'feishu_base_prepare_record_update'
/** Closed list of Phase D named connector tools; never implicitly included in legacy ceilings. */
export const OPTIONAL_CONNECTOR_TOOLS = [
  FEISHU_BASE_GET_RECORD_TOOL,
  FEISHU_BASE_PREPARE_RECORD_UPDATE_TOOL,
] as const
/** Model-facing named tool for querying the cloud project Plan board. */
export const PROJECT_PLAN_QUERY_TOOL = 'project_plan_query'
/** Model-facing named tool for mutating the cloud project Plan board under optimistic concurrency. */
export const PROJECT_PLAN_MUTATE_TOOL = 'project_plan_mutate'
/** Model-facing named tool for searching the confined headless project knowledge base. */
export const PROJECT_KB_RETRIEVE_TOOL = 'project_kb_retrieve'
/** Model-facing named tool for reading authorized citations/passages from the project knowledge base. */
export const PROJECT_KB_READ_TOOL = 'project_kb_read'
/** Model-facing named tool for pulling one digest-verified asset version from the project vault. */
export const PROJECT_ASSET_PULL_TOOL = 'project_asset_pull'
/** Model-facing named tool for pushing one digest-verified asset version to the project vault. */
export const PROJECT_ASSET_PUSH_TOOL = 'project_asset_push'
/** Closed list of P1 manifest v6 optional project workspace tools; never implicitly included in legacy ceilings. */
export const OPTIONAL_PROJECT_TOOLS = [
  PROJECT_PLAN_QUERY_TOOL,
  PROJECT_PLAN_MUTATE_TOOL,
  PROJECT_KB_RETRIEVE_TOOL,
  PROJECT_KB_READ_TOOL,
  PROJECT_ASSET_PULL_TOOL,
  PROJECT_ASSET_PUSH_TOOL,
] as const
/** Exact least-privilege tool allowlist for Stage 2 standing-team Lead sessions. */
export const TEAM_LEAD_PILOT_TOOLS = [
  'ask_user_question', 'read', 'write', 'edit',
  'send_message', 'list_agents', 'wait_agent', 'interrupt_agent',
  'team_task_create', 'team_task_list', 'team_task_get', 'team_task_update',
] as const
/** Exact least-privilege tool allowlist for Stage 2 standing-team child seat sessions. */
export const TEAM_SEAT_PILOT_TOOLS = [
  'read', 'write', 'edit',
  'send_message', 'list_agents', 'wait_agent',
  'team_task_list', 'team_task_get', 'team_task_update',
] as const

/** Execution role selecting which coordination tools are permitted beside confined file access. */
export type TaskToolRole = 'private' | 'team-lead' | 'team-seat'

/** Decision the runtime tool listener returns before dispatch. */
export type TaskToolDecision = { readonly kind: 'allow' } | { readonly kind: 'deny'; readonly reason: string }

const PILOT_DENIAL = 'This pilot does not allow shell, personal connectors, attachment ingestion, or other tools'

interface ToolArguments {
  file_path?: unknown
  path?: unknown
  target_file?: unknown
  paths?: unknown
  files?: unknown
}

function isToolArguments(value: unknown): value is ToolArguments {
  return typeof value === 'object' && value !== null
}

/**
 * Extract all declared path arguments (`file_path`, `path`, `target_file`, `paths`, `files`)
 * from a file tool invocation payload.
 *
 * @param args - Untrusted tool argument object.
 * @returns Ordered list of string path values supplied by the caller.
 */
export function requestedPaths(args: unknown): string[] {
  if (!isToolArguments(args)) return []
  const paths: string[] = []
  for (const key of PATH_FIELDS) {
    const value = args[key]
    if (typeof value === 'string') paths.push(value)
  }
  for (const key of PATH_LISTS) {
    const value = args[key]
    if (!Array.isArray(value)) continue
    for (const item of value) if (typeof item === 'string') paths.push(item)
  }
  return paths
}

/**
 * Decide one tool call for a task that already has a pinned snapshot and draft.
 * Private tasks allow only `ask_user_question`, `read`, `write`, and `edit`.
 * Standing-team Lead and seat sessions additionally allow bounded team coordination tools,
 * while shell, connectors, attachment ingestion, teammate spawning, and proposed actions stay denied.
 * Every file path argument is checked against the pinned snapshot (including group-readable file bounds) and task draft.
 * @param paths - The task's pinned input, private draft, execution cwd, and optional group-readable file allowlist.
 * @param name - Tool name.
 * @param args - Parsed tool arguments.
 * @param role - Session role; defaults to `private`.
 * @param allowedOptionalTools - Explicit effective optional tools granted for this pinned task (e.g. `web_search`, `web_fetch`).
 * @returns Allow when the tool is permitted and every resolved path stays inside the pin or draft. Otherwise deny.
 */
export async function decideTaskTool(
  paths: PinnedTaskPaths,
  name: string,
  args: unknown,
  role: TaskToolRole = 'private',
  allowedOptionalTools?: ReadonlySet<string>,
): Promise<TaskToolDecision> {
  try {
    // Only private assistant and team Lead sessions may ask the authorized requester a clarifying question.
    if (name === 'ask_user_question' && role !== 'team-seat') return { kind: 'allow' }
    if (role === 'private' && (name === 'web_search' || name === 'web_fetch')) {
      return allowedOptionalTools?.has(name) === true
        ? { kind: 'allow' }
        : { kind: 'deny', reason: PILOT_DENIAL }
    }
    if (role === 'private' && (OPTIONAL_CONNECTOR_TOOLS as readonly string[]).includes(name)) {
      return allowedOptionalTools?.has(name) === true
        ? { kind: 'allow' }
        : { kind: 'deny', reason: PILOT_DENIAL }
    }
    if ((OPTIONAL_PROJECT_TOOLS as readonly string[]).includes(name)) {
      return allowedOptionalTools?.has(name) === true
        ? { kind: 'allow' }
        : { kind: 'deny', reason: PILOT_DENIAL }
    }
    if ((PROJECT_MATERIAL_TOOLS as readonly string[]).includes(name)) {
      return allowedOptionalTools?.has(name) === true
        ? { kind: 'allow' }
        : { kind: 'deny', reason: PILOT_DENIAL }
    }
    if (role === 'team-lead' && TEAM_LEAD_COORDINATION_TOOLS.has(name)) return { kind: 'allow' }
    if (role === 'team-seat' && TEAM_SEAT_COORDINATION_TOOLS.has(name)) return { kind: 'allow' }
    if (!FILE_TOOLS.has(name)) return { kind: 'deny', reason: PILOT_DENIAL }
    const requested = requestedPaths(args)
    if (requested.length === 0) return { kind: 'deny', reason: 'File tool requires a path' }
    const mode = WRITE_TOOLS.has(name) ? 'write' : 'read'
    for (const path of requested) await confineTaskPath({ ...paths, cwd: paths.cwd ?? paths.draftPath }, path, mode)
    return { kind: 'allow' }
  } catch (error) {
    if (error instanceof TaskAdmissionError) return { kind: 'deny', reason: error.message }
    throw error
  }
}
