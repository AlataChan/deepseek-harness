/**
 * Typed dispatch targets and opt-in group-to-requester private DM configuration
 * for Feishu IM resident execution.
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu/dispatch-target
 */

import { z } from 'zod'
import { identifierFamilies } from './person-identity.ts'

const verifiedFeishuPersonSchema = z.object({
  provider: z.literal('feishu'),
  appId: z.string().min(1),
  tenantId: z.string().min(1),
  family: z.enum(identifierFamilies),
  value: z.string().min(1),
}).strict()

/** Standing-team roster IDs currently supported by the Feishu IM runtime provisioner. */
export const SUPPORTED_STANDING_TEAM_IDS = ['document'] as const

/** One supported standing-team roster ID. */
export type SupportedStandingTeamId = typeof SUPPORTED_STANDING_TEAM_IDS[number]

/**
 * Type guard verifying whether a standing-team roster ID is supported by the runtime provisioner.
 *
 * @param teamId - Candidate standing-team roster ID.
 * @returns True when `teamId` is a supported standing-team roster ID.
 */
export function isSupportedStandingTeamId(teamId: string): teamId is SupportedStandingTeamId {
  return (SUPPORTED_STANDING_TEAM_IDS as readonly string[]).includes(teamId)
}

/** Closed discriminated union identifying what executes an admitted IM request. */
export const dispatchTargetSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('agent'),
    assistantId: z.string().min(1),
  }).strict(),
  z.object({
    kind: z.literal('standing_team'),
    teamId: z.string().min(1),
    workspaceId: z.string().min(1),
  }).strict(),
  z.object({
    kind: z.literal('flow'),
    workflowId: z.string().min(1),
    workflowVersion: z.string().min(1),
  }).strict(),
])

/** Typed dispatch target (`Agent | StandingTeam | Flow`). */
export type DispatchTarget = z.infer<typeof dispatchTargetSchema>

/** One administrator-declared private DM binding entry for opt-in group-to-DM delivery. */
export const groupToDmBindingEntrySchema = z.object({
  person: verifiedFeishuPersonSchema,
  dmChatId: z.string().min(1),
  /**
   * Optional canonical target keys (`agent:<id>`, `standing_team:<teamId>:<workspaceId>`,
   * `flow:<workflowId>@<workflowVersion>`) permitted for this private DM binding.
   * When omitted, binds only the configured `groupToDm.target`.
   */
  allowedTargets: z.array(z.string().min(1)).min(1).optional(),
  revokedAt: z.string().min(1).nullable().optional(),
}).strict()

/** One validated configured private DM binding entry. */
export type GroupToDmBindingEntry = z.infer<typeof groupToDmBindingEntrySchema>

/** Opt-in configuration enabling allowlisted group-to-requester private DM detailed result delivery. */
export const groupToDmConfigSchema = z.object({
  enabled: z.boolean().default(false),
  /** Allowlisted Feishu group chat ID managed by this group-to-DM route. */
  groupChatId: z.string().min(1),
  /** Typed dispatch target executed when an allowlisted group `@mention` is admitted. */
  target: dispatchTargetSchema,
  /** Verified private DM bindings scoped to exact person, tenant/app, and permitted targets. */
  privateBindings: z.array(groupToDmBindingEntrySchema).default([]),
  /** Deterministic handling when an authorized requester lacks a verified active DM binding. */
  unpairedPolicy: z.enum(['pairing_guidance', 'refuse']).default('pairing_guidance'),
  /** When true, posts a bounded group-safe status notice after private DM delivery confirms. */
  groupStatusNotice: z.boolean().default(true),
  /**
   * When true, authenticated first-DM `p2p` intake pairs granted participants without executing
   * the model and offers a bounded owner-approved access-request path for ungranted participants.
   */
  selfServicePairing: z.boolean().default(true),
  /** Expiration window in milliseconds for pending ungranted access requests. */
  accessRequestTtlMs: z.number().int().positive().max(2_147_483_647).default(86_400_000),
}).strict().refine(
  config => config.privateBindings.every(entry => entry.dmChatId !== config.groupChatId),
  'Group-to-DM private binding dmChatId must not equal the source groupChatId',
)

/** Raw group-to-DM configuration before default resolution. */
export type GroupToDmRawConfig = z.input<typeof groupToDmConfigSchema>

/** Resolved group-to-DM configuration. */
export type GroupToDmConfig = z.output<typeof groupToDmConfigSchema>

function assertNever(value: never): never {
  throw new Error(`Unexpected dispatch target: ${JSON.stringify(value)}`)
}

/**
 * Compute the canonical stable key for a typed dispatch target.
 *
 * @param target - Typed dispatch target.
 * @returns Deterministic key used for binding allowlists and durable dispatch records.
 */
export function dispatchTargetKey(target: DispatchTarget): string {
  switch (target.kind) {
    case 'agent':
      return `agent:${target.assistantId}`
    case 'standing_team':
      return `standing_team:${target.teamId}:${target.workspaceId}`
    case 'flow':
      return `flow:${target.workflowId}@${target.workflowVersion}`
    default:
      return assertNever(target)
  }
}

/**
 * Render a group-safe, secret-free human label for a typed dispatch target.
 *
 * @param target - Typed dispatch target.
 * @returns Short display label safe to include in bounded group status notices.
 */
export function formatDispatchTargetLabel(target: DispatchTarget): string {
  switch (target.kind) {
    case 'agent':
      return `助理 ${target.assistantId}`
    case 'standing_team':
      return `常设团队 ${target.teamId}`
    case 'flow':
      return `流程 ${target.workflowId}@${target.workflowVersion}`
    default:
      return assertNever(target)
  }
}
