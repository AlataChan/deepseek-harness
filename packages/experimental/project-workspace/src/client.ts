/**
 * Browser-safe export outlet for the Project Workspace capability seam.
 * Re-exports pure types and the canonical `@` mention parser without loading
 * Host services or Node modules.
 * @module @deepseek-ai/dsh-experimental-project-workspace/client
 */

export type * from './types.ts'
export { ProjectActivityId, ProjectPlanCardId } from './ids.ts'
export {
  CANONICAL_MENTION_PREFIXES,
  LOCALIZED_MENTION_PREFIXES_ZH,
  PROJECT_MENTION_ALIASES,
  canonicalizeMentionToken,
  formatLocalizedMentionToken,
  formatProjectMentionsContext,
  formatProjectSessionPrompt,
  parseProjectMentions,
  resolveMentionAlias,
} from './mentions.ts'
