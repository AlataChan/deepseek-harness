/** Service Definition, canonical @-mention parser, and session projections for Project Workspaces. */

import { describe, expect, it } from 'vitest'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import {
  canonicalizeMentionToken,
  formatProjectMentionsContext,
  formatProjectSessionPrompt,
  parseProjectMentions,
  ProjectActivityId,
  ProjectPlanCardId,
  ProjectWorkspaceError,
  projectMentionsProjectionDefinition,
  projectSessionBindingProjectionDefinition,
  resolveMentionAlias,
  type ProjectSessionBinding,
} from '../src/index.ts'
import '../src/client.ts'

describe('project-workspace seam', () => {
  it('maps English and Chinese @ mention aliases onto identical canonical references', () => {
    const enInput = 'Please review @asset:notes/spec.md @todo:card-1 @expert:document @skill:review'
    const zhInput = '请查看 @资产：notes/spec.md @待办：card-1 @专家：document @技能：review'

    const enParsed = parseProjectMentions(enInput)
    const zhParsed = parseProjectMentions(zhInput)

    expect(enParsed.map(m => [m.kind, m.canonicalToken, m.target])).toEqual([
      ['asset', '@asset:notes/spec.md', 'notes/spec.md'],
      ['todo', '@todo:card-1', 'card-1'],
      ['expert', '@expert:document', 'document'],
      ['skill', '@skill:review', 'review'],
    ])
    expect(zhParsed.map(m => [m.kind, m.canonicalToken, m.target])).toEqual(
      enParsed.map(m => [m.kind, m.canonicalToken, m.target]),
    )

    // Deduplicates repeated canonical targets across aliases and handles quoted spaces.
    const mixed = parseProjectMentions('@文件:"My Notes.md" and @资产：“My Notes.md” and @团队:case')
    expect(mixed.map(m => m.canonicalToken)).toEqual([
      '@asset:"My Notes.md"',
      '@expert:case',
    ])
    expect(canonicalizeMentionToken('asset', 'My Notes.md')).toBe('@asset:"My Notes.md"')
    expect(resolveMentionAlias('常设团队')).toBe('expert')
    expect(resolveMentionAlias('unknown')).toBeUndefined()
  })

  it('folds immutable projectSessionBinding and cumulative projectMentions projections', () => {
    const wsId = WorkspaceId('ws-1')
    const first: ProjectSessionBinding = {
      workspaceId: wsId,
      projectTitle: 'Alpha',
      bundleRevision: 1,
      instructions: 'Always cite sources.',
      knowledgeLibraries: [{ libraryId: 'lib-1', displayName: 'Handbook' }],
      standingTeamId: 'document',
      standingTeamName: '公文班子',
      skills: [{ name: 'audit', description: 'Audit checklist', body: 'Check every link.' }],
      approvedCredentialRefs: [{ kind: 'ref', identifier: 'OPENAI_API_KEY', confirmedAt: 100 }],
      isPrivate: true,
      boundAt: 100,
    }
    const second: ProjectSessionBinding = { ...first, bundleRevision: 2, instructions: 'Mutated later' }

    const s0 = projectSessionBindingProjectionDefinition.init()
    expect(s0).toBeNull()
    const s1 = projectSessionBindingProjectionDefinition.apply(s0, {
      type: 'project/session-bound',
      data: first,
    } as never)
    expect(s1).toEqual(first)
    // Immutability: a later project/session-bound cannot overwrite the initial binding.
    const s2 = projectSessionBindingProjectionDefinition.apply(s1, {
      type: 'project/session-bound',
      data: second,
    } as never)
    expect(s2).toBe(s1)
    expect(projectSessionBindingProjectionDefinition.wire.view(s1)).toBe(s1)

    const m0 = projectMentionsProjectionDefinition.init()
    const m1 = projectMentionsProjectionDefinition.apply(m0, {
      type: 'project/mentions',
      data: {
        workspaceId: wsId,
        mentions: [{
          kind: 'asset',
          canonicalToken: '@asset:README.md',
          inputToken: '@资产:README.md',
          targetId: 'README.md',
          label: 'README.md',
          resolvedContent: 'Exact body v1',
        }],
      },
    } as never)
    const m2 = projectMentionsProjectionDefinition.apply(m1, {
      type: 'project/mentions',
      data: {
        workspaceId: wsId,
        mentions: [{
          kind: 'asset',
          canonicalToken: '@asset:README.md',
          inputToken: '@asset:README.md',
          targetId: 'README.md',
          label: 'README.md',
          resolvedContent: 'Exact body v2',
        }],
      },
    } as never)
    expect(m2).toHaveLength(1)
    expect(m2[0]?.resolvedContent).toBe('Exact body v2')

    const renderedPrompt = formatProjectSessionPrompt(first)
    expect(renderedPrompt).toContain('Always cite sources.')
    expect(renderedPrompt).toContain('Check every link.')
    expect(renderedPrompt).toContain('Handbook (lib-1)')
    expect(formatProjectMentionsContext(m2)).toContain('Exact body v2')
    expect(formatProjectMentionsContext([])).toBe('')
  })

  it('brands ids and builds typed ProjectWorkspaceError', () => {
    expect(ProjectPlanCardId('card-1')).toBe('card-1')
    expect(ProjectActivityId('act-1')).toBe('act-1')
    const err = new ProjectWorkspaceError('REVISION_CONFLICT', 'stale revision', {
      expectedRevision: 1,
      actualRevision: 2,
    })
    expect(err.code).toBe('REVISION_CONFLICT')
    expect(err.details).toEqual({ expectedRevision: 1, actualRevision: 2 })
  })

  it('ignores unknown aliases and blank quoted targets, formats optional fields, and validates projection schemas', () => {
    expect(parseProjectMentions('Ignore @unknown:foo and @asset:"   " keep @skill:lint')).toMatchObject([
      { kind: 'skill', canonicalToken: '@skill:lint', target: 'lint' },
    ])
    const wsId = WorkspaceId('ws-schema')
    const minimalBinding = projectSessionBindingProjectionDefinition.stateSchema.parse({
      workspaceId: wsId,
      projectTitle: 'Minimal',
      bundleRevision: 0,
      instructions: '',
      knowledgeLibraries: [],
      standingTeamId: 'team-only-id',
      skills: [{ name: 'bare-skill', body: 'Do the thing' }],
      approvedCredentialRefs: [{ kind: 'key', identifier: 'env:API_KEY', confirmedAt: 1 }],
      isPrivate: true,
      boundAt: 1,
    })
    expect(projectSessionBindingProjectionDefinition.wire.view(minimalBinding)).toEqual(minimalBinding)
    if (minimalBinding === null) throw new Error('expected minimalBinding')
    const promptMinimal = formatProjectSessionPrompt(minimalBinding)
    expect(promptMinimal).toContain('## Default Standing Team\nteam-only-id')
    expect(promptMinimal).toContain('### Skill: bare-skill\nDo the thing')

    const richBinding = projectSessionBindingProjectionDefinition.stateSchema.parse({
      workspaceId: wsId,
      projectTitle: 'Rich',
      bundleRevision: 2,
      instructions: 'Be concise',
      knowledgeLibraries: [{ libraryId: 'lib-1', displayName: 'Docs' }],
      standingTeamId: 'comms',
      standingTeamName: 'Comms Squad',
      skills: [{ name: 's1', description: 'Desc', body: 'Body' }],
      approvedCredentialRefs: [{ kind: 'ref', identifier: 'gh-pat', label: 'GitHub', confirmedAt: 2 }],
      isPrivate: false,
      boundAt: 2,
    })
    expect(richBinding?.standingTeamName).toBe('Comms Squad')
    expect(richBinding?.approvedCredentialRefs[0]?.label).toBe('GitHub')
    expect(formatProjectSessionPrompt({
      workspaceId: wsId,
      projectTitle: 'Empty',
      bundleRevision: 0,
      instructions: '   ',
      knowledgeLibraries: [],
      skills: [],
      approvedCredentialRefs: [],
      isPrivate: true,
      boundAt: 0,
    })).toBe('')

    const parsedMentions = projectMentionsProjectionDefinition.stateSchema.parse([
      {
        kind: 'todo',
        canonicalToken: '@todo:c1',
        inputToken: '@todo:c1',
        targetId: 'c1',
        label: 'Card',
        resolvedContent: 'Details',
        isPrivate: true,
      },
      {
        kind: 'asset',
        canonicalToken: '@asset:a.md',
        inputToken: '@asset:a.md',
        targetId: 'a.md',
        label: 'a.md',
        resolvedContent: 'Text',
      },
    ])
    expect(projectMentionsProjectionDefinition.wire.view(parsedMentions)).toEqual(parsedMentions)
  })
})
