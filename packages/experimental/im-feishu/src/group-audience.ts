/**
 * Current group audience. Missing membership or a missing grant fails closed.
 * @module @deepseek-ai/dsh-experimental-im-feishu/group-audience
 */
import { z } from 'zod'
import { readFile } from 'node:fs/promises'

/**
 * Authoritative platform membership observation without host source policy.
 * Produced by Feishu `/open-apis/im/v1/chats/:chat_id/members` pagination or keyless fixtures.
 */
export const groupMembershipObservationSchema = z.object({
  complete: z.boolean(),
  members: z.array(z.string().min(1)),
  observedAt: z.string().datetime(),
}).strict()

/** One platform membership observation before combining with host source readability. */
export type GroupMembershipObservation = z.infer<typeof groupMembershipObservationSchema>

/**
 * One audience observation. `observedAt` is when this coverage was established.
 * A file is the keyless qualification source. A live lookup returns membership that the host pairs with source readability.
 */
export interface GroupAudienceSnapshot {
  readonly complete: boolean
  readonly sourceReadable: boolean
  readonly members: readonly string[]
  readonly observedAt: string
}

const audienceFileSchema = z.object({
  complete: z.boolean(),
  sourceReadable: z.boolean(),
  members: z.array(z.string().min(1)),
  observedAt: z.string().datetime(),
}).strict()

/**
 * Combine an authenticated membership observation with host-verified group source readability.
 * @param membership - Membership returned by the Feishu API, or undefined when unresolved.
 * @param sourceReadable - Whether the bound project and pinned snapshot approve group reading.
 * @returns Combined audience snapshot, or undefined when membership is absent.
 */
export function composeGroupAudience(
  membership: GroupMembershipObservation | undefined,
  sourceReadable: boolean,
): GroupAudienceSnapshot | undefined {
  if (!membership) return undefined
  return {
    complete: membership.complete,
    sourceReadable,
    members: membership.members,
    observedAt: membership.observedAt,
  }
}

/**
 * Read the keyless audience file. A missing field, including `observedAt`, is unresolved.
 * Callers still reject a snapshot that is older than the configured maximum age.
 * @param path - Absolute path of the qualification audience file.
 * @returns The snapshot, or undefined when coverage cannot be established.
 */
export async function readAudienceFile(path: string): Promise<GroupAudienceSnapshot | undefined> {
  try {
    const parsed = audienceFileSchema.safeParse(JSON.parse(await readFile(path, 'utf8')))
    if (!parsed.success) return undefined
    return parsed.data
  } catch (error) {
    // A missing or unreadable file is unresolved coverage, not an empty audience.
    if (!(error instanceof Error)) throw error
    return undefined
  }
}

/**
 * Intersect the current group with current person grants and source readability.
 * An empty membership list does not prove that nobody else can see the result.
 * @param snapshot - Latest audience, or undefined when the check did not complete.
 * @param grantKeys - Current owner and reader keys.
 * @param now - Clock used to reject a stale observation.
 * @param maxAgeMs - Maximum age of `observedAt`. An older or future observation is unresolved.
 * @returns Ok, or a stable reason to withhold the task or the send.
 */
export function assessGroupAudience(
  snapshot: GroupAudienceSnapshot | undefined,
  grantKeys: readonly string[],
  now: number,
  maxAgeMs: number,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  if (!Number.isFinite(now) || !Number.isInteger(maxAgeMs) || maxAgeMs < 1) {
    return { ok: false, reason: 'membership coverage is unresolved' }
  }
  if (!snapshot || !snapshot.complete || snapshot.members.length === 0) {
    return { ok: false, reason: 'membership coverage is unresolved' }
  }
  const observed = Date.parse(snapshot.observedAt)
  if (!Number.isFinite(observed) || observed > now || now - observed > maxAgeMs) {
    return { ok: false, reason: 'membership coverage is stale' }
  }
  if (!snapshot.sourceReadable) return { ok: false, reason: 'group-readable sources are unresolved' }
  const grants = new Set(grantKeys)
  if (snapshot.members.some(member => !grants.has(member))) {
    return { ok: false, reason: 'a group member has no current grant' }
  }
  return { ok: true }
}
