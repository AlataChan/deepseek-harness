/**
 * Browser-safe export outlet for the Project Workspace capability seam.
 * Re-exports pure types and the canonical `@` mention parser without loading
 * Host services or Node modules.
 * @module @deepseek-ai/dsh-experimental-project-workspace/client
 */

export * from './types.ts'
export {
  CANONICAL_MENTION_PREFIXES,
  PROJECT_MENTION_ALIASES,
  canonicalizeMentionToken,
  formatProjectMentionsContext,
  formatProjectSessionPrompt,
  parseProjectMentions,
  resolveMentionAlias,
} from './mentions.ts'
