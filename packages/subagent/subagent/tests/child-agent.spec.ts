import { describe, expect, it } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { ScopedPermissionGrant } from '@deepseek-ai/dsh-sandbox-policy'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import { appendDelegatedPolicyOverrides, captureDelegatedPolicyOverrides, resolveChildAgentOptions } from '../src/child-agent.ts'

function parentAgent(): Agent {
  const id = SessionId('parent')
  return {
    id,
    options: {
      provider: 'parent-provider',
      model: 'parent-model',
      reasoningEffort: ReasoningEffortId('high'),
      maxTokens: 512,
    },
    session: Session.create(id),
  } as Agent
}

describe('child Agent options', () => {
  it('inherits the parent effort while the exact route is unchanged', () => {
    expect(resolveChildAgentOptions(parentAgent(), undefined, 1)).toEqual({
      provider: 'parent-provider',
      model: 'parent-model',
      reasoningEffort: 'high',
      maxTokens: 512,
      subagentDepth: 1,
    })
  })

  it('clears an inherited effort when the child route changes', () => {
    expect(resolveChildAgentOptions(parentAgent(), { model: 'child-model' }, 1)).toEqual({
      provider: 'parent-provider',
      model: 'child-model',
      maxTokens: 512,
      subagentDepth: 1,
    })
  })

  it('keeps an explicit child effort when the child route changes', () => {
    expect(resolveChildAgentOptions(parentAgent(), {
      provider: 'child-provider',
      model: 'child-model',
      reasoningEffort: ReasoningEffortId('max'),
    }, 1)).toEqual({
      provider: 'child-provider',
      model: 'child-model',
      reasoningEffort: 'max',
      maxTokens: 512,
      subagentDepth: 1,
    })
  })

  it('inherits the latest logged request selection over creation-time values', () => {
    const parent = parentAgent()
    parent.session.append('request/header', {
      header: {
        config: {
          provider: 'current-provider',
          model: 'current-model',
          reasoningEffort: ReasoningEffortId('low'),
        },
      },
      reason: 'initial',
    })

    expect(resolveChildAgentOptions(parent, undefined, 1)).toEqual({
      provider: 'current-provider',
      model: 'current-model',
      reasoningEffort: 'low',
      maxTokens: 512,
      subagentDepth: 1,
    })
  })

  it('inherits both task-scoped and workspace-scoped grants at spawn while keeping workspace grants workspace-scoped', () => {
    const childSession = Session.create(SessionId('child-grant-inherit'))
    const wsId = brandString<WorkspaceId>('ws-inherit-1')
    const taskGrant: ScopedPermissionGrant = {
      grantId: 'g-task-1',
      scope: 'task',
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      workspaceId: wsId,
      workspacePath: '/work/ws-1',
      sessionId: SessionId('parent-origin'),
      grantedAt: 100,
      expiresAt: 10_000,
    }
    const workspaceGrant: ScopedPermissionGrant = {
      grantId: 'g-ws-1',
      scope: 'workspace',
      mode: 'workspace-write',
      capabilities: ['command'],
      workspaceId: wsId,
      workspacePath: '/work/ws-1',
      grantedAt: 100,
      expiresAt: 10_000,
    }

    appendDelegatedPolicyOverrides(childSession, {
      permissionPreset: undefined,
      sandboxMode: undefined,
      approvalPolicy: undefined,
      scopedGrants: [taskGrant, workspaceGrant],
    })

    const grantEvents = childSession.snapshotEvents().filter(e => e.type === 'permission/scoped-grants')
    expect(grantEvents).toHaveLength(1)
    const grants = grantEvents[0]!.data.grants
    expect(grants).toHaveLength(2)
    expect(grants[0]).toMatchObject({
      grantId: 'g-task-1',
      scope: 'task',
      sessionId: childSession.id,
      delegatedFromSessionId: SessionId('parent-origin'),
      source: 'delegation',
    })
    expect(grants[1]).toMatchObject({
      grantId: 'g-ws-1',
      scope: 'workspace',
      workspaceId: wsId,
      source: 'delegation',
    })
    expect(grants[1]?.sessionId).toBeUndefined()
    expect(grants[1]?.delegatedFromSessionId).toBeUndefined()

    // captureDelegatedPolicyOverrides captures active scoped grants from parent.ctx.sandboxPolicy.
    const parent = parentAgent()
    const parentWithPolicy = {
      ...parent,
      ctx: {
        get: (name: string) => (name === 'sandboxPolicy'
          ? { activeScopedGrants: () => [taskGrant, workspaceGrant], overrideOf: () => undefined }
          : undefined),
      } as Agent['ctx'],
    } as Agent
    const captured = captureDelegatedPolicyOverrides(parentWithPolicy)
    expect(captured.scopedGrants).toEqual([taskGrant, workspaceGrant])
  })
})
