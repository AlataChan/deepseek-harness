/**
 * Live and cold unbind of sessions that hang one library across legacy
 * single-library and ordered multi-library logs.
 * @module @deepseek-ai/dsh-experimental-desktop-ask-knowledge/unbind
 */

import type { Context } from '@deepseek-ai/cordis'
import { SessionSeq, type Session, type SessionEvent, type SessionId } from '@deepseek-ai/dsh-session'
import {
  AskKnowledgeError,
  foldAskKnowledgeBindings,
  removeAskKnowledgeBinding,
  type AskKnowledgeBinding,
  type AskKnowledgeLibraryId,
} from '@deepseek-ai/dsh-host-ask-knowledge'

/**
 * Fold the legacy primary ask-knowledge bind (first remaining entry of
 * `askKnowledgeBindings`, or null when empty) from a log.
 * @param events - session events.
 * @returns current primary bind, or null.
 */
export function foldAskKnowledgeBinding(
  events: readonly { readonly type: string; readonly data: unknown }[],
): { libraryId: string; displayName: string } | null {
  return foldAskKnowledgeBindings(events)[0] ?? null
}

/**
 * Read the ordered bindings currently projected on a live Session.
 * @param ctx - Host context.
 * @param session - live Session.
 * @returns current ordered bindings.
 */
export function readLiveAskKnowledgeBindings(
  ctx: Context,
  session: Session,
): readonly AskKnowledgeBinding[] {
  const projections = ctx.get('sessionProjections')
  if (projections !== undefined) {
    const snap = projections.snapshot(session, ['askKnowledgeBindings', 'askKnowledgeBinding']).values
    if (isBindingList(snap.askKnowledgeBindings)) return snap.askKnowledgeBindings
    if (isBinding(snap.askKnowledgeBinding)) return [snap.askKnowledgeBinding]
  }
  // oxlint-disable-next-line typescript/no-deprecated -- Live binding fallback without projection; migration deferred.
  return foldAskKnowledgeBindings(session.snapshotEvents())
}

/**
 * Session ids currently bound to `libraryId` (live first, then cold).
 * @param ctx - Host context.
 * @param libraryId - catalog id.
 * @returns bound identities.
 */
export async function listBoundSessionIds(
  ctx: Context,
  libraryId: AskKnowledgeLibraryId,
): Promise<SessionId[]> {
  const ids = new Set<string>()
  const sessions = ctx.get('sessions')
  if (sessions !== undefined) {
    for (const session of sessions.list()) {
      const bindings = readLiveAskKnowledgeBindings(ctx, session)
      if (bindings.some(binding => binding.libraryId === libraryId)) ids.add(session.id)
    }
  }
  const persistence = ctx.get('sessionPersistence')
  if (persistence !== undefined) {
    const snapshots = await persistence.list()
    for (const snapshot of snapshots) {
      const sessionId = snapshot.header.id
      if (ids.has(sessionId)) continue
      if (sessions?.get(sessionId) !== undefined) continue
      const handle = await persistence.open(sessionId, 'read')
      try {
        const bindings = foldAskKnowledgeBindings((await handle.read()).events)
        if (bindings.some(binding => binding.libraryId === libraryId)) ids.add(sessionId)
      } finally {
        await handle.close()
      }
    }
  }
  return [...ids] as SessionId[]
}

/**
 * Unbind `libraryId` on a live Session or, after a live re-check, on persistence.
 * Preserves all other bound libraries in their existing order; when removing
 * the final remaining library, clears the binding cleanly.
 * Caller must already hold that session mutex.
 * @param ctx - Host context.
 * @param sessionId - identity.
 * @param libraryId - library being removed or detached.
 */
export async function unbindSession(
  ctx: Context,
  sessionId: SessionId,
  libraryId: AskKnowledgeLibraryId,
): Promise<void> {
  const live = ctx.get('sessions')?.get(sessionId)
  if (live !== undefined) {
    appendUnbound(ctx, live, libraryId)
    return
  }
  const persistence = ctx.get('sessionPersistence')
  if (persistence === undefined) return
  const raced = ctx.get('sessions')?.get(sessionId)
  if (raced !== undefined) {
    appendUnbound(ctx, raced, libraryId)
    return
  }
  const handle = await persistence.open(sessionId, 'write')
  try {
    const stillLive = ctx.get('sessions')?.get(sessionId)
    if (stillLive !== undefined) {
      appendUnbound(ctx, stillLive, libraryId)
      return
    }
    const { events } = await handle.read()
    const current = foldAskKnowledgeBindings(events)
    if (current.length > 0 && !current.some(item => item.libraryId === libraryId)) return
    const remaining = removeAskKnowledgeBinding(current, libraryId)
    const last = events.at(-1)
    const seq = last === undefined ? SessionSeq(0) : SessionSeq(last.seq + 1)
    const event = (
      remaining.length > 0
        ? {
          type: 'ask-knowledge/binding-removed',
          seq,
          time: Date.now(),
          data: { libraryId, bindings: remaining },
        }
        : {
          type: 'ask-knowledge/unbound',
          seq,
          time: Date.now(),
          data: { libraryId },
        }
    ) as SessionEvent
    await handle.append([event])
    await handle.flush()
  } finally {
    await handle.close()
  }
}

function appendUnbound(ctx: Context, session: Session, libraryId: AskKnowledgeLibraryId): void {
  const current = readLiveAskKnowledgeBindings(ctx, session)
  if (current.length > 0 && !current.some(item => item.libraryId === libraryId)) return
  const remaining = removeAskKnowledgeBinding(current, libraryId)
  if (remaining.length > 0) {
    session.append('ask-knowledge/binding-removed', { libraryId, bindings: remaining })
    return
  }
  session.append('ask-knowledge/unbound', { libraryId })
}

function isBinding(value: unknown): value is { libraryId: string; displayName: string } {
  if (typeof value !== 'object' || value === null) return false
  const record = value as { libraryId?: unknown; displayName?: unknown }
  return typeof record.libraryId === 'string' && typeof record.displayName === 'string'
}

function isBindingList(value: unknown): value is readonly AskKnowledgeBinding[] {
  return Array.isArray(value) && value.every(isBinding)
}

/**
 * Refuse persistence writes when the id is live.
 * @param ctx - Host context.
 * @param sessionId - identity.
 */
export function assertNotLiveForPersistence(ctx: Context, sessionId: SessionId): void {
  if (ctx.get('sessions')?.get(sessionId) !== undefined) {
    throw new AskKnowledgeError('session-busy', `session ${sessionId} is live; use Session.append`)
  }
}
