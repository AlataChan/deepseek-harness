/**
 * Group intake for one registered project group.
 * Mention metadata selects the bound bot. Display text and @all do not.
 * @module @deepseek-ai/dsh-experimental-im-feishu/group-mention
 */

import type { IdentifierFamily } from './person-identity.ts'

/** One Feishu mention. An empty open id is not the bound bot. */
export interface MentionRef {
  readonly key: string
  readonly name?: string
  readonly openId?: string
}

/** Why a group message is or is not a task request. */
export type MentionClass = 'bound-bot' | 'all' | 'other' | 'chatter'

/** Registered group the deployment accepts. Other groups stay ignored. */
export interface RegisteredGroupRoute {
  readonly appId: string
  readonly tenantId: string
  readonly chatId: string
  readonly botOpenId: string
  readonly operatorId: string
  readonly targetTenantId: string
  /** For one inbound event, the quoted reply that ingress verified as sent to this group. */
  readonly verifiedBotReplyId?: string | undefined
  /** Identifier family requested from Feishu group membership lookup. Defaults to `open_id`. */
  readonly memberIdType?: IdentifierFamily | undefined
}

/**
 * Classify mention metadata.
 * `@all` wins even when the bound bot is also named. A different bot is not this roster.
 * @param mentions - Mention records from the Feishu event. Text alone is chatter.
 * @param botOpenId - Exact open id of this deployment's bot.
 * @returns The class the transport and ingress both apply.
 */
export function classifyGroupMention(mentions: readonly MentionRef[], botOpenId: string): MentionClass {
  if (mentions.some(isBroadcast)) return 'all'
  if (botOpenId !== '' && mentions.some(mention => mention.openId === botOpenId)) return 'bound-bot'
  if (mentions.length > 0) return 'other'
  return 'chatter'
}

/**
 * Decide whether this message may enter the durable inbox as work.
 * A group delivery requires a bound bot mention or an exact quote of its confirmed public reply.
 * @param message - Normalized chat, identifiers, and mentions.
 * @param route - The one project group, or absent when this deployment has no group.
 * @returns `private` for a DM, `admit` for the bound mention, or `ignore`.
 */
export function groupIntakeDecision(
  message: {
    readonly chatType: 'p2p' | 'group'
    readonly chatId: string
    readonly appId: string
    readonly tenantId: string
    readonly mentions?: readonly MentionRef[]
    readonly replyToMessageId?: string | undefined
  },
  route: RegisteredGroupRoute | undefined,
): 'private' | 'admit' | 'ignore' {
  if (message.chatType === 'p2p') return 'private'
  if (!route || message.chatId !== route.chatId || message.appId !== route.appId || message.tenantId !== route.tenantId) return 'ignore'
  const mention = classifyGroupMention(message.mentions ?? [], route.botOpenId)
  if (mention === 'bound-bot') return 'admit'
  if (mention === 'chatter' && message.replyToMessageId !== undefined && message.replyToMessageId === route.verifiedBotReplyId) return 'admit'
  return 'ignore'
}

/**
 * Strip verified bound-bot mention placeholders from an admitted group message.
 * Broadcast frames, mentions of other identities, and unverified text stay unchanged.
 * @param text - Message text as delivered by Feishu.
 * @param mentions - Mention metadata from the Feishu event.
 * @param botOpenId - Exact open id of this deployment's bound bot.
 * @returns Text with verified bound-bot placeholders and any immediately following leading separator removed.
 */
export function stripBoundBotMention(
  text: string,
  mentions: readonly MentionRef[] | undefined,
  botOpenId: string,
): string {
  if (!mentions || classifyGroupMention(mentions, botOpenId) !== 'bound-bot') return text
  const keys = Array.from(new Set(
    mentions
      .filter(mention => mention.openId === botOpenId && mention.key !== '')
      .map(mention => mention.key),
  )).sort((a, b) => b.length - a.length)
  if (keys.length === 0) return text
  const pattern = keys.map(escapeRegExp).join('|')
  const leading = new RegExp(`^(?:\\s*(?:${pattern})(?:[\\s,，:：、;；]+|-(?=\\s|$))*)+`)
  const strippedLeading = text.replace(leading, '')
  const inline = new RegExp(`[ \\t]*(?:${pattern})[ \\t]*`, 'g')
  const stripped = strippedLeading.replace(inline, (match, offset: number, source: string) => {
    const before = offset > 0 ? source[offset - 1] : ''
    const after = source[offset + match.length] ?? ''
    if (before === '' || before === '\n' || after === '' || after === '\n') return ''
    return ' '
  })
  return stripped === text ? text : stripped.trim()
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function isBroadcast(mention: MentionRef): boolean {
  return mention.key === '@_all' || mention.name === '所有人'
}
