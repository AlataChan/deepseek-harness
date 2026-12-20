/**
 * Session projection definitions for immutable project session bindings and
 * resolved canonical `@` mentions.
 * @module @deepseek-ai/dsh-experimental-project-workspace/session
 */

import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import { z } from 'zod'
import type {
  ProjectCredentialBinding,
  ProjectResolvedSkill,
  ProjectSessionBinding,
  ResolvedProjectMention,
} from './types.ts'

const credentialBindingSchema: z.ZodType<ProjectCredentialBinding> = z.object({
  kind: z.union([z.literal('ref'), z.literal('key')]),
  identifier: z.string().min(1),
  label: z.string().optional(),
  confirmedAt: z.number(),
}).transform((raw): ProjectCredentialBinding => ({
  kind: raw.kind,
  identifier: raw.identifier,
  confirmedAt: raw.confirmedAt,
  ...raw.label === undefined ? {} : { label: raw.label },
}))

const knowledgeRefSchema = z.object({
  libraryId: z.string().min(1),
  displayName: z.string(),
})

const resolvedSkillSchema: z.ZodType<ProjectResolvedSkill> = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  body: z.string(),
}).transform((raw): ProjectResolvedSkill => ({
  name: raw.name,
  body: raw.body,
  ...raw.description === undefined ? {} : { description: raw.description },
}))

const projectSessionBindingValueSchema: z.ZodType<ProjectSessionBinding> = z.object({
  workspaceId: z.string().min(1),
  projectTitle: z.string(),
  bundleRevision: z.number().int().nonnegative(),
  instructions: z.string(),
  knowledgeLibraries: z.array(knowledgeRefSchema),
  standingTeamId: z.string().min(1).optional(),
  standingTeamName: z.string().optional(),
  skills: z.array(resolvedSkillSchema),
  approvedCredentialRefs: z.array(credentialBindingSchema),
  isPrivate: z.boolean(),
  boundAt: z.number(),
}).transform((raw): ProjectSessionBinding => ({
  workspaceId: brandString<WorkspaceId>(raw.workspaceId),
  projectTitle: raw.projectTitle,
  bundleRevision: raw.bundleRevision,
  instructions: raw.instructions,
  knowledgeLibraries: raw.knowledgeLibraries,
  skills: raw.skills,
  approvedCredentialRefs: raw.approvedCredentialRefs,
  isPrivate: raw.isPrivate,
  boundAt: raw.boundAt,
  ...raw.standingTeamId === undefined ? {} : { standingTeamId: raw.standingTeamId },
  ...raw.standingTeamName === undefined ? {} : { standingTeamName: raw.standingTeamName },
}))

const projectSessionBindingSchema = z.union([projectSessionBindingValueSchema, z.null()])

const resolvedMentionSchema: z.ZodType<ResolvedProjectMention> = z.object({
  kind: z.union([z.literal('asset'), z.literal('todo'), z.literal('expert'), z.literal('skill')]),
  canonicalToken: z.string().min(1),
  inputToken: z.string().min(1),
  targetId: z.string().min(1),
  label: z.string(),
  resolvedContent: z.string(),
  isPrivate: z.boolean().optional(),
}).transform((raw): ResolvedProjectMention => ({
  kind: raw.kind,
  canonicalToken: raw.canonicalToken,
  inputToken: raw.inputToken,
  targetId: raw.targetId,
  label: raw.label,
  resolvedContent: raw.resolvedContent,
  ...raw.isPrivate === undefined ? {} : { isPrivate: raw.isPrivate },
}))

const projectMentionsSchema = z.array(resolvedMentionSchema)

/**
 * Projection folding `'project/session-bound'`. The first binding recorded on
 * a Session is immutable — later project edits never rewrite an existing
 * Session's resolved bundle.
 */
export const projectSessionBindingProjectionDefinition = {
  key: 'projectSessionBinding',
  stateSchema: projectSessionBindingSchema,
  init: () => null,
  apply: (
    state: ProjectSessionBinding | null,
    event: SessionEvent,
  ): ProjectSessionBinding | null => {
    if (event.type !== 'project/session-bound') return state
    return state ?? event.data
  },
  wire: { viewSchema: projectSessionBindingSchema, view: state => state },
  stateVersion: 1,
} satisfies ProjectionDefinition<'projectSessionBinding', ProjectSessionBinding | null>

/**
 * Projection folding `'project/mentions'`, accumulating canonical resolved
 * mentions (updating an identical canonical token in place with its latest
 * resolved content while preserving order).
 */
export const projectMentionsProjectionDefinition = {
  key: 'projectMentions',
  stateSchema: projectMentionsSchema,
  init: (): ResolvedProjectMention[] => [],
  apply: (
    state: ResolvedProjectMention[],
    event: SessionEvent,
  ): ResolvedProjectMention[] => {
    if (event.type !== 'project/mentions') return state
    if (event.data.replace === true) return [...event.data.mentions]
    const next = [...state]
    for (const incoming of event.data.mentions) {
      const idx = next.findIndex(item => item.canonicalToken === incoming.canonicalToken)
      if (idx >= 0) next[idx] = incoming
      else next.push(incoming)
    }
    return next
  },
  wire: { viewSchema: projectMentionsSchema, view: state => state },
  stateVersion: 1,
} satisfies ProjectionDefinition<'projectMentions', ResolvedProjectMention[]>
