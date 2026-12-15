/**
 * Bounded recall over sessions already limited to one person, assistant, and private chat.
 * @module @deepseek-ai/dsh-experimental-im-feishu/private-recall
 */
import type { SessionEvent } from '@deepseek-ai/dsh-session'

/** Sessions considered before any log is read. */
export const RECALL_SESSION_LIMIT = 8
/** Events read from one allowed session. */
export const RECALL_EVENT_LIMIT = 20
/** Characters returned around one match. */
export const RECALL_EXCERPT_LIMIT = 180

/** A candidate session. Revoked and group rows are dropped before a query. */
export interface RecallCandidate {
  readonly sessionId: string
  readonly personKey: string
  readonly assistantId: string
  readonly audienceChatId: string
  readonly revoked: boolean
  readonly group: boolean
}

/** The citation returned to the conversation. It is not a transcript. */
export interface RecallHit {
  readonly sessionId: string
  readonly excerpt: string
}

/**
 * Keep sessions this person can still read with this assistant in this private chat.
 * @param sessions - Candidates, newest first.
 * @param current - Person, assistant, and private audience.
 * @returns At most {@link RECALL_SESSION_LIMIT} session ids.
 */
export function selectRecallSessions(sessions: readonly RecallCandidate[], current: {
  readonly personKey: string
  readonly assistantId: string
  readonly audienceChatId: string
}): readonly string[] {
  const ids: string[] = []
  for (const session of sessions) {
    if (ids.length >= RECALL_SESSION_LIMIT) break
    if (session.revoked || session.group) continue
    if (session.personKey !== current.personKey || session.assistantId !== current.assistantId) continue
    if (session.audienceChatId !== current.audienceChatId) continue
    if (ids.includes(session.sessionId)) continue
    ids.push(session.sessionId)
  }
  return ids
}

/**
 * Choose the term a recall looks for. The term is data, not a query language.
 * @param text - The person's message.
 * @returns A short literal term.
 */
export function recallQuery(text: string): string {
  if (text.includes('截止日期')) return '截止日期'
  if (text.includes('期限')) return '期限'
  const content = text
    .replace(/还记得|上次说的|之前说过|之前聊过|查一下我之前|回忆一下|历史记录|上次|什么时候交|是什么|吗|呢|哪天/g, '')
    .replace(/\s+/g, '')
  return firstCodePoints(content === '' ? text.replace(/\s+/g, '') : content, 16)
}

function firstCodePoints(text: string, limit: number): string {
  let result = ''
  let count = 0
  for (const char of text) {
    if (count >= limit) break
    result += char
    count += 1
  }
  return result
}

/**
 * A short window around the term. The rest of the event is not returned.
 * @param text - One event's text.
 * @param query - Literal term.
 * @returns The window, or undefined when the term is absent.
 */
export function boundedExcerpt(text: string, query: string): string | undefined {
  const index = text.indexOf(query)
  if (query === '' || index < 0) return undefined
  const start = Math.max(0, index - 40)
  const end = Math.min(text.length, index + query.length + 80)
  return text.slice(start, end).replace(/\s+/g, ' ').slice(0, RECALL_EXCERPT_LIMIT)
}

/**
 * Plain text of model answers, capped per session.
 * User requests, the current prompt, and recall notes are not source material.
 * @param events - One session log.
 * @returns Bounded lines. Tool, user, and reasoning events are omitted.
 */
export function linesFromEvents(events: readonly SessionEvent[]): readonly string[] {
  const lines: string[] = []
  for (const event of events) {
    if (lines.length >= RECALL_EVENT_LIMIT) break
    const text = eventText(event)
    if (text === '') continue
    lines.push(text)
  }
  return lines
}

/**
 * Search only the supplied session ids.
 * A query callback is used when present. A miss falls back to the same ids' bounded lines.
 * @param sessionIds - Ids already constrained to the current person, assistant, and private chat.
 * @param query - Literal term.
 * @param readLines - Reads bounded text for one allowed id.
 * @param searchOne - Optional session-query read for one allowed id.
 * @returns The first bounded hit, or undefined when none of the allowed sessions contain the term.
 */
export async function recallExcerpt(
  sessionIds: readonly string[],
  query: string,
  readLines: (sessionId: string) => Promise<readonly string[]>,
  searchOne?: (sessionId: string, query: string) => Promise<string | undefined>,
): Promise<RecallHit | undefined> {
  const allowed = sessionIds.slice(0, RECALL_SESSION_LIMIT)
  if (query === '' || allowed.length === 0) return undefined
  if (searchOne) {
    for (const sessionId of allowed) {
      let snippet: string | undefined
      try {
        snippet = await searchOne(sessionId, query)
      } catch (error) {
        // A disabled or unindexed query still leaves the bounded log readable.
        if (!(error instanceof Error)) throw error
        snippet = undefined
      }
      const excerpt = snippet === undefined ? undefined : visibleCitation(snippet, query)
      if (excerpt !== undefined) return { sessionId, excerpt }
    }
  }
  for (const sessionId of allowed) {
    const lines = (await readLines(sessionId)).slice(0, RECALL_EVENT_LIMIT)
    for (const line of lines) {
      const excerpt = visibleCitation(line, query)
      if (excerpt !== undefined) return { sessionId, excerpt }
    }
  }
  return undefined
}

/**
 * Cite an accepted fact before falling back to written model answers.
 * @param facts - Accepted answers from the current person's permitted private sessions.
 * @param query - Literal term for the fact.
 * @returns The first matching answer with its source session.
 */
export function recallAcceptedFact(
  facts: ReadonlyArray<{ readonly sessionId: string; readonly question: string; readonly answer: string }>,
  query: string,
): RecallHit | undefined {
  if (query === '') return undefined
  for (const { sessionId, question, answer } of facts) {
    const text = answer.replace(/\s+/g, ' ').trim()
    if (text === '') continue
    const direct = visibleCitation(text, query)
    if (direct !== undefined) return { sessionId, excerpt: direct }
    if (question.includes(query)) {
      const excerpt = visibleCitation(`${query}：${text}`, query)
      if (excerpt !== undefined) return { sessionId, excerpt }
    }
  }
  return undefined
}

const CONTROL_LINE = new RegExp([
  '^(route:|assistant:|status:|recall-source:|recall-audience:|excerpt:|ask:|next-request:',
  String.raw`|clarify-id:|clarify:|Project snapshot|task-|Task |process-read=|TOOL\b|guidelines\b)`,
].join(''))

/**
 * A readable sentence that contains the term. Control lines and raw identifiers are not cited.
 * @param text - One event's text.
 * @param query - Literal term.
 * @returns The window, or undefined when no readable line contains the term.
 */
function visibleCitation(text: string, query: string): string | undefined {
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '' || trimmed === query || CONTROL_LINE.test(trimmed)) continue
    const excerpt = boundedExcerpt(trimmed, query)
    if (excerpt !== undefined && !/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(excerpt)) {
      return excerpt
    }
  }
  return undefined
}

function eventText(event: SessionEvent): string {
  // Only a model answer is eligible. A user request and a recall note are not a prior exchange.
  if (event.type !== 'assistant/message' || event.data.message.source.kind !== 'model') return ''
  return blocks(event.data.message.content)
}

function blocks(content: readonly { readonly type: string; readonly text?: string }[]): string {
  return content.flatMap(block => block.type === 'text' && block.text !== undefined ? [block.text] : []).join('\n')
}
