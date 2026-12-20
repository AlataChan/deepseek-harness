/**
 * Canonical `@asset`, `@todo`, `@expert`, and `@skill` mention parser and
 * deterministic prompt formatters shared between Host and Client.
 * Maps localized Chinese and English input aliases onto identical canonical
 * tokens and events.
 * @module @deepseek-ai/dsh-experimental-project-workspace/mentions
 */

import type {
  ParsedProjectMention,
  ProjectMentionKind,
  ProjectSessionBinding,
  ResolvedProjectMention,
} from './types.ts'

/** Canonical prefix token for each mention category. */
export const CANONICAL_MENTION_PREFIXES: Readonly<Record<ProjectMentionKind, string>> = {
  asset: '@asset',
  todo: '@todo',
  expert: '@expert',
  skill: '@skill',
}

/** Localized Chinese prefix token for each mention category. */
export const LOCALIZED_MENTION_PREFIXES_ZH: Readonly<Record<ProjectMentionKind, string>> = {
  asset: '@资产',
  todo: '@待办',
  expert: '@专家',
  skill: '@技能',
}

/**
 * Localized Chinese and English input aliases mapped to each canonical mention
 * kind. All aliases normalize to the exact same canonical `@asset`, `@todo`,
 * `@expert`, or `@skill` reference.
 */
export const PROJECT_MENTION_ALIASES: Readonly<Record<string, ProjectMentionKind>> = {
  // @asset
  asset: 'asset',
  assets: 'asset',
  file: 'asset',
  files: 'asset',
  doc: 'asset',
  kb: 'asset',
  资产: 'asset',
  文件: 'asset',
  资料: 'asset',
  文档: 'asset',
  知识: 'asset',
  // @todo
  todo: 'todo',
  todos: 'todo',
  task: 'todo',
  tasks: 'todo',
  plan: 'todo',
  card: 'todo',
  待办: 'todo',
  任务: 'todo',
  计划: 'todo',
  卡片: 'todo',
  // @expert
  expert: 'expert',
  experts: 'expert',
  team: 'expert',
  agent: 'expert',
  member: 'expert',
  专家: 'expert',
  团队: 'expert',
  常设团队: 'expert',
  员工: 'expert',
  助手: 'expert',
  // @skill
  skill: 'skill',
  skills: 'skill',
  技能: 'skill',
}

/** Prefix identifying Ask Knowledge library mentions under `@asset`. */
export const KNOWLEDGE_LIBRARY_ASSET_PREFIX = 'kb:'

/** Prefix distinguishing explicit workspace-relative file mentions from `kb:<libraryId>` libraries. */
export const WORKSPACE_FILE_ASSET_PREFIX = './'

const NEEDS_MENTION_QUOTES_RE = /[\s"“”\\,，;；、。！？：(（)）[\]【】]/

/**
 * Return the unambiguous `@asset` target string for one workspace-relative file
 * path. Paths starting with `kb:` are prefixed with `./` so picking a workspace
 * file never collides with `@asset:kb:<libraryId>` library syntax; all other
 * paths are preserved verbatim including leading/trailing spaces, literal
 * backslashes, and punctuation.
 * @param relativePath - Exact workspace-relative file path.
 * @returns Unambiguous `@asset` target string for serialization or `explicitMentions`.
 */
export function formatWorkspaceFileAssetTarget(relativePath: string): string {
  if (relativePath.startsWith(KNOWLEDGE_LIBRARY_ASSET_PREFIX)) {
    return `${WORKSPACE_FILE_ASSET_PREFIX}${relativePath}`
  }
  return relativePath
}

/**
 * Serialize one mention target so outer spaces, internal whitespace, quotes,
 * backslashes, brackets, parentheses, commas, and semicolons round-trip
 * losslessly across Client and Host parsers.
 */
function serializeMentionTarget(target: string): string {
  if (!NEEDS_MENTION_QUOTES_RE.test(target)) return target
  return `"${target.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
}

/** Unescape `\\` and `\"` inside an ASCII double-quoted mention target in one pass. */
function unescapeAsciiQuotedTarget(raw: string): string {
  return raw.replace(/\\(["\\])/g, '$1')
}

/** Unescape `\\` and `\”` inside a Chinese curly-quoted mention target in one pass. */
function unescapeCurlyQuotedTarget(raw: string): string {
  return raw.replace(/\\([”\\])/g, '$1')
}

/**
 * Resolve one localized or English mention alias to its canonical category.
 * @param alias - Raw alias after `@` (for example `asset`, `资产`, `todo`, `待办`).
 * @returns Canonical {@link ProjectMentionKind}, or `undefined` when unrecognized.
 */
export function resolveMentionAlias(alias: string): ProjectMentionKind | undefined {
  const normalized = alias.trim().toLowerCase()
  return PROJECT_MENTION_ALIASES[normalized]
}

/**
 * Build the canonical serialized reference token for one entity.
 * @param kind - Canonical mention kind.
 * @param target - Target identifier or path.
 * @returns Canonical token string (`@asset:<target>`, `@todo:<target>`, `@expert:<target>`, `@skill:<target>`).
 */
export function canonicalizeMentionToken(kind: ProjectMentionKind, target: string): string {
  return `${CANONICAL_MENTION_PREFIXES[kind]}:${serializeMentionTarget(target)}`
}

/**
 * Build a localized mention token matching `locale` (`@资产:` / `@待办:` /
 * `@专家:` / `@技能:` for Chinese locales, canonical ASCII prefixes otherwise)
 * using the exact same quoting and escaping rules as {@link canonicalizeMentionToken}.
 * @param kind - Canonical mention kind.
 * @param target - Target identifier or path.
 * @param locale - Active BCP-47 locale identifier.
 * @returns Localized mention token ready to insert into a composer draft.
 */
export function formatLocalizedMentionToken(
  kind: ProjectMentionKind,
  target: string,
  locale: string,
): string {
  const prefix = locale.toLowerCase().startsWith('zh')
    ? LOCALIZED_MENTION_PREFIXES_ZH[kind]
    : CANONICAL_MENTION_PREFIXES[kind]
  return `${prefix}:${serializeMentionTarget(target)}`
}

const MENTION_PATTERN = new RegExp(
  '(^|[\\s,，;；:：、。！？(（[【]|[\\u4e00-\\u9fff])'
  + '@([A-Za-z\\u4e00-\\u9fff]+)[:：]'
  + '(?:"((?:[^"\\\\]|\\\\.)*)"|“((?:[^”\\\\]|\\\\.)*)”|([^\\s,，;；、。！？：)）\\]】]+))',
  'g',
)

/**
 * Parse every recognized `@` mention (English or Chinese alias) from user text,
 * mapping all localized aliases onto identical canonical references while
 * deduplicating repeated canonical mentions in first-occurrence order.
 * @param text - Raw composer input text.
 * @returns Ordered deduplicated canonical mentions.
 */
export function parseProjectMentions(text: string): readonly ParsedProjectMention[] {
  const results: ParsedProjectMention[] = []
  const seen = new Set<string>()
  const matcher = new RegExp(MENTION_PATTERN.source, 'g')
  let match: RegExpExecArray | null
  while ((match = matcher.exec(text)) !== null) {
    const leading = match[1] as string
    const alias = match[2] as string
    const kind = resolveMentionAlias(alias)
    if (kind === undefined) continue
    const quotedAscii = match[3]
    const quotedZh = match[4]
    const rawTarget = quotedAscii !== undefined
      ? unescapeAsciiQuotedTarget(quotedAscii)
      : quotedZh !== undefined
        ? unescapeCurlyQuotedTarget(quotedZh)
        : (match[5] as string)
    if (rawTarget.trim().length === 0) continue
    const target = rawTarget
    const canonicalToken = canonicalizeMentionToken(kind, target)
    if (seen.has(canonicalToken)) continue
    seen.add(canonicalToken)
    const inputToken = match[0].slice(leading.length)
    results.push({
      kind,
      canonicalToken,
      inputToken,
      alias,
      target,
    })
  }
  return results
}

/**
 * Format an immutable {@link ProjectSessionBinding} into deterministic
 * model-visible system-prompt text containing exact inherited instructions,
 * exact skill bodies, standing team metadata, and bound knowledge libraries.
 * @param binding - Session-bound immutable project configuration.
 * @returns Rendered prompt text, or empty string when nothing is configured.
 */
export function formatProjectSessionPrompt(binding: ProjectSessionBinding): string {
  const bodySections: string[] = []
  if (binding.instructions.trim().length > 0) {
    bodySections.push(`## Project Instructions\n${binding.instructions.trim()}`)
  }
  if (binding.standingTeamId !== undefined) {
    const teamLabel = binding.standingTeamName !== undefined && binding.standingTeamName.length > 0
      ? `${binding.standingTeamName} (${binding.standingTeamId})`
      : binding.standingTeamId
    bodySections.push(`## Default Standing Team\n${teamLabel}`)
  }
  if (binding.knowledgeLibraries.length > 0) {
    const list = binding.knowledgeLibraries
      .map((lib, index) => `${index + 1}. ${lib.displayName} (${lib.libraryId})`)
      .join('\n')
    bodySections.push(`## Bound Knowledge Libraries (search order)\n${list}`)
  }
  if (binding.skills.length > 0) {
    const renderedSkills = binding.skills.map((skill) => {
      const header = skill.description !== undefined && skill.description.trim().length > 0
        ? `### Skill: ${skill.name} — ${skill.description.trim()}`
        : `### Skill: ${skill.name}`
      return `${header}\n${skill.body}`
    }).join('\n\n')
    bodySections.push(`## Project Skills\n${renderedSkills}`)
  }
  if (binding.approvedCredentialRefs.length > 0) {
    const refs = binding.approvedCredentialRefs
      .map(ref => `- [${ref.kind}] ${ref.identifier}`)
      .join('\n')
    bodySections.push(`## Declared Credential References (names only; secrets stay outside prompts)\n${refs}`)
  }
  if (bodySections.length === 0) return ''
  return [
    `# Project Workspace: ${binding.projectTitle} (bundle revision ${binding.bundleRevision})`,
    ...bodySections,
  ].join('\n\n')
}

/**
 * Format resolved canonical `@asset`, `@todo`, `@expert`, and `@skill`
 * mentions into deterministic model-visible context blocks carrying exact
 * entity content.
 * @param mentions - Resolved mentions logged on the session.
 * @returns Rendered context text, or empty string when no mentions exist.
 */
export function formatProjectMentionsContext(mentions: readonly ResolvedProjectMention[]): string {
  if (mentions.length === 0) return ''
  const blocks = mentions.map(mention =>
    `### ${mention.canonicalToken} (${mention.label})\n${mention.resolvedContent}`,
  )
  return `## Resolved Project Mentions\n\n${blocks.join('\n\n')}`
}
