/**
 * Model-facing `project_plan_query` and `project_plan_mutate` tools operating
 * on the same transactional local SQLite Plan store as the Desktop UI.
 * @module @deepseek-ai/dsh-experimental-desktop-project-workspace/tools
 */

import { realpathSync } from 'node:fs'
import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import {
  ProjectPlanCardId,
  ProjectWorkspaceError,
  type ProjectProjectionAudience,
  type ProjectWorkspaceService,
} from '@deepseek-ai/dsh-experimental-project-workspace'

function safeRealpath(path: string | undefined): string | undefined {
  if (path === undefined) return undefined
  try {
    return realpathSync(path)
  } catch (error: unknown) {
    // Missing or unreadable directory cannot resolve to a live workspace.
    void error
    return undefined
  }
}

interface ResolvedSessionScope {
  readonly workspaceId: WorkspaceId
  readonly sessionId: SessionId
  readonly isSharedSession: boolean
}

function isDelegatedHeader(header: {
  readonly origin?: string
  readonly delegationDepth?: number
}): boolean {
  return header.origin === 'subagent' || (header.delegationDepth ?? 0) > 0
}

interface ResolvedToolOwner {
  readonly ownerSessionId: SessionId
  readonly ownerSession?: Session
  readonly lineageSessionIds: readonly SessionId[]
}

function resolveToolSessionOwner(
  ctx: Context,
  session: Session,
): ResolvedToolOwner | undefined {
  if (!isDelegatedHeader(session.header)) {
    return {
      ownerSessionId: session.id,
      ownerSession: session,
      lineageSessionIds: [session.id],
    }
  }
  const sessions = ctx.get('sessions')
  const lineage: SessionId[] = [session.id]
  const visited = new Set<SessionId>([session.id])
  let header = session.header
  while (isDelegatedHeader(header)) {
    const parentId = header.parentSession
    if (parentId === undefined || visited.has(parentId)) return undefined
    visited.add(parentId)
    lineage.push(parentId)
    const parent = sessions?.get(parentId)
    if (parent === undefined) {
      if ((header.delegationDepth ?? 1) <= 1) {
        return {
          ownerSessionId: parentId,
          lineageSessionIds: lineage,
        }
      }
      return undefined
    }
    if (!isDelegatedHeader(parent.header)) {
      return {
        ownerSessionId: parent.id,
        ownerSession: parent,
        lineageSessionIds: lineage,
      }
    }
    header = parent.header
  }
  /* v8 ignore next -- loop returns upon finding a non-delegated owner or terminating fail-closed. */
  return undefined
}

function resolveSessionScope(ctx: Context, session: Session | undefined): ResolvedSessionScope {
  if (session === undefined) {
    throw new ProjectWorkspaceError('WORKSPACE_NOT_FOUND', 'project plan tools require an active workspace session')
  }
  const registry = ctx.get('workspaceRegistry')
  if (registry === undefined) {
    throw new ProjectWorkspaceError('WORKSPACE_NOT_FOUND', 'workspaceRegistry is unavailable')
  }
  const owner = resolveToolSessionOwner(ctx, session)
  if (owner === undefined) {
    throw new ProjectWorkspaceError(
      'WORKSPACE_NOT_FOUND',
      `delegated session "${session.id}" has no active workspace owner`,
    )
  }
  if (owner.lineageSessionIds.some(id => registry.archivedSessionIds.includes(id))) {
    throw new ProjectWorkspaceError(
      'WORKSPACE_NOT_FOUND',
      `session "${session.id}" belongs to an archived workspace session`,
    )
  }
  const sessionCwd = safeRealpath(session.header.cwd)
  if (sessionCwd === undefined) {
    throw new ProjectWorkspaceError(
      'WORKSPACE_NOT_FOUND',
      `session "${session.id}" does not have an accessible workspace directory`,
    )
  }
  if (owner.ownerSession !== undefined && owner.ownerSession !== session) {
    const ownerCwd = safeRealpath(owner.ownerSession.header.cwd)
    if (ownerCwd !== sessionCwd) {
      throw new ProjectWorkspaceError(
        'WORKSPACE_NOT_FOUND',
        `delegated session "${session.id}" directory does not match its owning session`,
      )
    }
  }

  const projections = ctx.get('sessionProjections')
  const sessionBinding = projections?.snapshot(session, ['projectSessionBinding']).values.projectSessionBinding ?? null
  const ownerBinding = owner.ownerSession !== undefined && owner.ownerSession !== session
    ? (projections?.snapshot(owner.ownerSession, ['projectSessionBinding']).values.projectSessionBinding ?? null)
    : null
  if (sessionBinding !== null && ownerBinding !== null && sessionBinding.workspaceId !== ownerBinding.workspaceId) {
    throw new ProjectWorkspaceError(
      'WORKSPACE_NOT_FOUND',
      `session "${session.id}" workspace binding disagrees with its owning session`,
    )
  }
  const binding = sessionBinding ?? ownerBinding
  if (binding !== null) {
    // Bound WorkspaceId is authoritative; require active non-archived membership
    // on that exact WorkspaceId and canonical path, never falling back by cwd.
    const workspace = registry.get(binding.workspaceId)
    if (
      workspace === undefined
      || !workspace.sessionIds.includes(owner.ownerSessionId)
      || safeRealpath(workspace.path) !== sessionCwd
    ) {
      throw new ProjectWorkspaceError(
        'WORKSPACE_NOT_FOUND',
        `session "${session.id}" is not an active member of bound workspace "${binding.workspaceId}"`,
      )
    }
    const isSharedSession = (sessionBinding !== null && !sessionBinding.isPrivate)
      || (ownerBinding !== null && !ownerBinding.isPrivate)
    return {
      workspaceId: workspace.id,
      sessionId: session.id,
      isSharedSession,
    }
  }

  for (const workspace of registry.list()) {
    if (
      workspace.sessionIds.includes(owner.ownerSessionId)
      && safeRealpath(workspace.path) === sessionCwd
    ) {
      return { workspaceId: workspace.id, sessionId: session.id, isSharedSession: false }
    }
  }
  throw new ProjectWorkspaceError(
    'WORKSPACE_NOT_FOUND',
    `session "${session.id}" is not an active member of a registered workspace`,
  )
}

/**
 * Register `project_plan_query` and `project_plan_mutate` on `ctx.tools`.
 * @param ctx - Host context with `ctx.tools` and `ctx.workspaceRegistry`.
 * @param service - Project workspace service owning the transactional Plan store.
 * @param options - Optional hook to await pending ordinary session auto-binding.
 * @returns Disposer removing both tools.
 */
export function registerProjectPlanTools(
  ctx: Context,
  service: ProjectWorkspaceService,
  options?: { readonly awaitSessionBind?: (sessionId: SessionId) => Promise<void> },
): () => void {
  const tools = ctx.get('tools')
  if (tools === undefined) return () => {}

  const queryTool = tools.register(defineTool({
    name: 'project_plan_query',
    description:
      'Query the current workspace Project Plan board (one transactional source of truth shared with the Plan UI). Private cards and private task links are omitted from shared projections.',
    parameters: {
      status: {
        type: 'string',
        enum: ['todo', 'in_progress', 'review', 'done'],
        description: 'Optional workflow column filter.',
      },
      audience: {
        type: 'string',
        enum: ['shared', 'local-owner'],
        description: 'Projection visibility: "shared" (default, excludes private cards and private task links) or "local-owner".',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          workspaceId: { type: 'string', required: true },
          boardRevision: { type: 'integer', required: true },
          audience: { type: 'string', required: true },
          planExportEnabled: { type: 'boolean', required: true },
          cards: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                cardId: { type: 'string', required: true },
                revision: { type: 'integer', required: true },
                title: { type: 'string', required: true },
                description: { type: 'string', required: true },
                status: { type: 'string', required: true },
                priority: { type: 'string', required: true },
                position: { type: 'integer', required: true },
                assigneeKind: { type: 'string', required: true },
                assigneeId: { type: 'string' },
                assigneeLabel: { type: 'string' },
                linkedSessionId: { type: 'string' },
                linkedSessionTitle: { type: 'string' },
                isPrivate: { type: 'boolean', required: true },
              },
            },
          },
        },
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    presentCall: () => ({ card: 'generic', title: 'project_plan_query' }),
    presentResult: () => ({ card: 'generic' }),
    async execute(args, exec) {
      if (exec.agent?.session !== undefined && options?.awaitSessionBind !== undefined) {
        await options.awaitSessionBind(exec.agent.session.id)
      }
      const { workspaceId, isSharedSession } = resolveSessionScope(ctx, exec.agent?.session)
      // Shared sessions are strictly clamped to `'shared'` and can never read private cards or private links.
      const audience: ProjectProjectionAudience = isSharedSession
        ? 'shared'
        : (args.audience === 'local-owner' ? 'local-owner' : 'shared')
      const board = await service.queryPlan({
        workspaceId,
        audience,
        ...args.status === undefined ? {} : { status: args.status },
      })
      return {
        workspaceId: board.workspaceId,
        boardRevision: board.boardRevision,
        audience: board.audience,
        planExportEnabled: board.planExportEnabled,
        cards: board.cards.map(card => ({
          cardId: card.cardId,
          revision: card.revision,
          title: card.title,
          description: card.description,
          status: card.status,
          priority: card.priority,
          position: card.position,
          assigneeKind: card.assigneeKind,
          ...card.assigneeId === null ? {} : { assigneeId: card.assigneeId },
          ...card.assigneeLabel === null ? {} : { assigneeLabel: card.assigneeLabel },
          ...card.linkedSessionId === undefined ? {} : { linkedSessionId: card.linkedSessionId },
          ...card.linkedSessionTitle === undefined ? {} : { linkedSessionTitle: card.linkedSessionTitle },
          isPrivate: card.isPrivate,
        })),
      }
    },
  }))

  const mutateTool = tools.register(defineTool({
    name: 'project_plan_mutate',
    description:
      'Create, update, move, or delete a card on the workspace Project Plan board under optimistic expectedRevision concurrency. Mutates the same local SQLite store as the Plan UI and stays separate from session-owned team task boards.',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['create', 'update', 'move', 'delete'],
        description: 'Plan board operation to execute.',
      },
      expectedRevision: {
        type: 'integer',
        required: true,
        description: 'Optimistic concurrency guard: current boardRevision for create/move/delete, or current card revision for update.',
      },
      cardId: {
        type: 'string',
        description: 'Target cardId (required for update, move, and delete).',
      },
      title: {
        type: 'string',
        description: 'Card title (required for create; optional for update).',
      },
      description: {
        type: 'string',
        description: 'Optional card description.',
      },
      status: {
        type: 'string',
        enum: ['todo', 'in_progress', 'review', 'done'],
        description: 'Card column status (required for move; optional for create/update).',
      },
      priority: {
        type: 'string',
        enum: ['low', 'medium', 'high'],
        description: 'Optional card priority.',
      },
      position: {
        type: 'integer',
        description: 'Optional 0-based position inside the target column for move.',
      },
      assigneeKind: {
        type: 'string',
        enum: ['unassigned', 'member', 'team'],
        description: 'Optional assignee category.',
      },
      assigneeId: {
        type: 'string',
        description: 'Optional assignee identifier.',
      },
      assigneeLabel: {
        type: 'string',
        description: 'Optional assignee display label.',
      },
      linkedSessionId: {
        type: 'string',
        description: 'Optional linked session id.',
      },
      isPrivate: {
        type: 'boolean',
        description: 'Mark card private locally (excluded from shared projections and PROJECT_PLAN.md export).',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: { type: 'string', required: true },
          workspaceId: { type: 'string', required: true },
          boardRevision: { type: 'integer', required: true },
          cardId: { type: 'string' },
          cardRevision: { type: 'integer' },
          status: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    presentCall: () => ({ card: 'generic', title: 'project_plan_mutate' }),
    presentResult: () => ({ card: 'generic' }),
    async execute(args, exec) {
      if (exec.agent?.session !== undefined && options?.awaitSessionBind !== undefined) {
        await options.awaitSessionBind(exec.agent.session.id)
      }
      const { workspaceId, sessionId, isSharedSession } = resolveSessionScope(ctx, exec.agent?.session)
      const expectedRevision = args.expectedRevision
      if (expectedRevision < 0) {
        throw new ProjectWorkspaceError('INVALID_INPUT', 'expectedRevision must be a non-negative integer')
      }
      const actor = `session:${sessionId}`

      const assertSharedLinkAllowed = async (linkedSessionId: SessionId | undefined): Promise<void> => {
        if (!isSharedSession || linkedSessionId === undefined) return
        const sharedSessions = await service.listProjectSessions({ workspaceId, audience: 'shared' })
        if (!sharedSessions.some(item => item.sessionId === linkedSessionId)) {
          throw new ProjectWorkspaceError('INVALID_INPUT', 'shared sessions may only link explicitly shared project sessions')
        }
      }

      const assertSharedCardTargetAllowed = async (targetCardId: ProjectPlanCardId): Promise<void> => {
        if (!isSharedSession) return
        const sharedBoard = await service.queryPlan({ workspaceId, audience: 'shared' })
        if (!sharedBoard.cards.some(item => item.cardId === targetCardId)) {
          throw new ProjectWorkspaceError('CARD_NOT_FOUND', `plan card "${targetCardId}" not found`)
        }
      }

      const linkedSessionId = args.linkedSessionId === undefined ? undefined : args.linkedSessionId as SessionId

      if (args.action === 'create') {
        if (isSharedSession && args.isPrivate === true) {
          throw new ProjectWorkspaceError('INVALID_INPUT', 'shared sessions cannot create private plan cards')
        }
        await assertSharedLinkAllowed(linkedSessionId)
        const created = await service.createPlanCard({
          workspaceId,
          expectedRevision,
          title: args.title ?? '',
          ...args.description === undefined ? {} : { description: args.description },
          ...args.status === undefined ? {} : { status: args.status },
          ...args.priority === undefined ? {} : { priority: args.priority },
          ...args.assigneeKind === undefined ? {} : { assigneeKind: args.assigneeKind },
          ...args.assigneeId === undefined ? {} : { assigneeId: args.assigneeId },
          ...args.assigneeLabel === undefined ? {} : { assigneeLabel: args.assigneeLabel },
          ...linkedSessionId === undefined ? {} : { linkedSessionId },
          ...args.isPrivate === undefined ? {} : { isPrivate: args.isPrivate },
          actor,
        })
        return {
          action: 'create',
          workspaceId,
          boardRevision: created.boardRevision,
          cardId: created.card.cardId,
          cardRevision: created.card.revision,
          status: created.card.status,
        }
      }

      const rawCardId = args.cardId?.trim() ?? ''
      if (rawCardId.length === 0) {
        throw new ProjectWorkspaceError('INVALID_INPUT', `cardId is required for action "${args.action}"`)
      }
      const cardId = ProjectPlanCardId(rawCardId)
      await assertSharedCardTargetAllowed(cardId)

      switch (args.action) {
        case 'update': {
          if (isSharedSession && args.isPrivate === true) {
            throw new ProjectWorkspaceError('INVALID_INPUT', 'shared sessions cannot mark plan cards private')
          }
          await assertSharedLinkAllowed(linkedSessionId)
          const updated = await service.updatePlanCard({
            workspaceId,
            cardId,
            expectedRevision,
            ...args.title === undefined ? {} : { title: args.title },
            ...args.description === undefined ? {} : { description: args.description },
            ...args.status === undefined ? {} : { status: args.status },
            ...args.priority === undefined ? {} : { priority: args.priority },
            ...args.assigneeKind === undefined ? {} : { assigneeKind: args.assigneeKind },
            ...args.assigneeId === undefined ? {} : { assigneeId: args.assigneeId },
            ...args.assigneeLabel === undefined ? {} : { assigneeLabel: args.assigneeLabel },
            ...linkedSessionId === undefined ? {} : { linkedSessionId },
            ...args.isPrivate === undefined ? {} : { isPrivate: args.isPrivate },
            actor,
          })
          return {
            action: 'update',
            workspaceId,
            boardRevision: updated.boardRevision,
            cardId: updated.card.cardId,
            cardRevision: updated.card.revision,
            status: updated.card.status,
          }
        }
        case 'move': {
          if (args.status === undefined) {
            throw new ProjectWorkspaceError('INVALID_INPUT', 'status is required for action "move"')
          }
          const moved = await service.movePlanCard({
            workspaceId,
            cardId,
            expectedRevision,
            status: args.status,
            ...args.position === undefined ? {} : { position: args.position },
            actor,
          })
          return {
            action: 'move',
            workspaceId,
            boardRevision: moved.boardRevision,
            cardId: moved.card.cardId,
            cardRevision: moved.card.revision,
            status: moved.card.status,
          }
        }
        case 'delete': {
          const deleted = await service.deletePlanCard({
            workspaceId,
            cardId,
            expectedRevision,
            actor,
          })
          return {
            action: 'delete',
            workspaceId,
            boardRevision: deleted.boardRevision,
            cardId,
          }
        }
      }
    },
  }))

  return () => {
    queryTool()
    mutateTool()
  }
}
