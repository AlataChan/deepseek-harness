/** Service Definition, canonical @-mention parser, and session projections for Project Workspaces. */

import { describe, expect, it } from 'vitest'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import {
  canonicalizeMentionToken,
  formatLocalizedMentionToken,
  formatProjectMentionsContext,
  formatProjectSessionPrompt,
  formatWorkspaceFileAssetTarget,
  KNOWLEDGE_LIBRARY_ASSET_PREFIX,
  parseProjectMentions,
  ProjectActivityId,
  ProjectPlanCardId,
  ProjectWorkspaceError,
  projectMentionsProjectionDefinition,
  projectSessionBindingProjectionDefinition,
  resolveMentionAlias,
  WORKSPACE_FILE_ASSET_PREFIX,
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

    const mReplaced = projectMentionsProjectionDefinition.apply(m2, {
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
        replace: true,
      },
    } as never)
    expect(mReplaced).toHaveLength(1)
    expect(mReplaced[0]?.resolvedContent).toBe('Exact body v1')
    const mCleared = projectMentionsProjectionDefinition.apply(mReplaced, {
      type: 'project/mentions',
      data: { workspaceId: wsId, mentions: [], replace: true },
    } as never)
    expect(mCleared).toEqual([])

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

  it('quotes, escapes, and round-trips filenames and card titles with CJK/ASCII punctuation, commas, brackets, quotes, and backslashes in both locales', () => {
    const filenames = [
      '项目计划（初稿）.md',
      'report(v2).md',
      'notes[1].md',
      'data,2026.csv',
      'Goal "Alpha" 1.md',
      'read me.txt',
      'quarter;brief.md',
      '简报【春】.md',
      '计划，2026；一.md',
      '“引用”文件.md',
      'dir\\sub\\a\\"b.md',
    ]

    for (const filename of filenames) {
      for (const locale of ['en-US', 'zh-CN'] as const) {
        const localized = formatLocalizedMentionToken('asset', filename, locale)
        const canonical = canonicalizeMentionToken('asset', filename)
        const parsedLocalized = parseProjectMentions(`请查看${localized}，并对比 (${canonical}).`)
        expect(parsedLocalized).toHaveLength(1)
        expect(parsedLocalized[0]?.target).toBe(filename)
        expect(parsedLocalized[0]?.canonicalToken).toBe(canonical)

        const reparsedCanonical = parseProjectMentions(canonical)
        expect(reparsedCanonical).toHaveLength(1)
        expect(reparsedCanonical[0]?.target).toBe(filename)
        expect(reparsedCanonical[0]?.canonicalToken).toBe(canonical)
      }
    }

    // Card titles with Chinese parentheses and embedded quotes round-trip symmetrically.
    expect(canonicalizeMentionToken('todo', '里程碑（一）')).toBe('@todo:"里程碑（一）"')
    expect(parseProjectMentions(canonicalizeMentionToken('todo', '里程碑（一）'))[0]?.target).toBe('里程碑（一）')
    expect(formatLocalizedMentionToken('todo', 'Goal "Alpha" 1', 'en')).toBe('@todo:"Goal \\"Alpha\\" 1"')
    expect(parseProjectMentions(formatLocalizedMentionToken('todo', 'Goal "Alpha" 1', 'en'))[0]?.target).toBe('Goal "Alpha" 1')

    // Curly quotes with escaped closing quote/backslash and email addresses stay accurate.
    expect(parseProjectMentions('@资产:“a\\\\b\\”c”')[0]?.target).toBe('a\\b”c')
    expect(parseProjectMentions('Contact user@asset:topics.md for help')).toEqual([])

    // Plain ASCII identifiers remain unquoted and stable.
    expect(canonicalizeMentionToken('asset', 'topics.md')).toBe('@asset:topics.md')
    expect(formatLocalizedMentionToken('asset', 'topics.md', 'zh-CN')).toBe('@资产:topics.md')
    expect(formatLocalizedMentionToken('todo', 'card-1', 'zh-CN')).toBe('@待办:card-1')

    // Outer spaces, literal backslashes, and kb:-prefixed workspace file disambiguation stay exact and distinct.
    expect(KNOWLEDGE_LIBRARY_ASSET_PREFIX).toBe('kb:')
    expect(WORKSPACE_FILE_ASSET_PREFIX).toBe('./')
    expect(formatWorkspaceFileAssetTarget('overview.txt')).toBe('overview.txt')
    expect(formatWorkspaceFileAssetTarget('  overview.txt')).toBe('  overview.txt')
    expect(formatWorkspaceFileAssetTarget('overview.txt ')).toBe('overview.txt ')
    expect(formatWorkspaceFileAssetTarget('draft\\overview.txt')).toBe('draft\\overview.txt')
    expect(formatWorkspaceFileAssetTarget('brief:one.txt')).toBe('brief:one.txt')
    expect(formatWorkspaceFileAssetTarget('  kb:leading-space.txt')).toBe('  kb:leading-space.txt')
    expect(formatWorkspaceFileAssetTarget('kb:overview.txt')).toBe('./kb:overview.txt')
    expect(formatWorkspaceFileAssetTarget('kb:  spaced\\name (1).txt ')).toBe('./kb:  spaced\\name (1).txt ')

    const outerAndBackslash = [
      '  overview.txt',
      'overview.txt ',
      '  both spaces  .txt ',
      'draft\\overview.txt',
      'trailing\\',
      './kb:overview.txt',
      './kb:  spaced\\name (1).txt ',
    ]
    for (const target of outerAndBackslash) {
      for (const locale of ['en-US', 'zh-CN'] as const) {
        const localized = formatLocalizedMentionToken('asset', target, locale)
        const canonical = canonicalizeMentionToken('asset', target)
        const parsed = parseProjectMentions(`Compare ${localized} and ${canonical}`)
        expect(parsed).toHaveLength(1)
        expect(parsed[0]?.target).toBe(target)
        expect(parsed[0]?.canonicalToken).toBe(canonical)
      }
    }
    expect(parseProjectMentions('@资产:“  overview.txt ”')[0]?.target).toBe('  overview.txt ')
    const distinctTokens = parseProjectMentions(
      '@asset:overview.txt @asset:"  overview.txt" @asset:"overview.txt " @asset:"draft\\\\overview.txt" @asset:draft/overview.txt @asset:kb:lib-1 @asset:./kb:lib-1',
    )
    expect(distinctTokens.map(m => m.target)).toEqual([
      'overview.txt',
      '  overview.txt',
      'overview.txt ',
      'draft\\overview.txt',
      'draft/overview.txt',
      'kb:lib-1',
      './kb:lib-1',
    ])

    // Full-width Chinese sentence and enumeration punctuation terminates unquoted mentions cleanly
    // while targets that literally contain those punctuation marks are quoted and round-trip losslessly.
    expect(parseProjectMentions('请总结 @资产:notes.md。').map(m => m.target)).toEqual(['notes.md'])
    expect(parseProjectMentions('请检查 @资产:notes.md！').map(m => m.target)).toEqual(['notes.md'])
    expect(parseProjectMentions('这是什么 @资产:notes.md？').map(m => m.target)).toEqual(['notes.md'])
    expect(parseProjectMentions('对比 @资产:a.md、@资产:b.md').map(m => m.target)).toEqual(['a.md', 'b.md'])
    expect(parseProjectMentions('参考 @资产:notes.md：重点看第一段').map(m => m.target)).toEqual(['notes.md'])
    expect(parseProjectMentions('对比 @资产:kb:lib-1、@资产:./kb:overview.txt、@待办:card-1。').map(m => m.target))
      .toEqual(['kb:lib-1', './kb:overview.txt', 'card-1'])

    for (const zhPunctName of ['一、总则.md', '阶段一：调研.md', '注意！疑问？句号。.md']) {
      for (const locale of ['en-US', 'zh-CN'] as const) {
        const localized = formatLocalizedMentionToken('asset', zhPunctName, locale)
        const canonical = canonicalizeMentionToken('asset', zhPunctName)
        expect(localized).toContain('"')
        expect(parseProjectMentions(`请查看${localized}、并核对${canonical}！`).map(m => m.target)).toEqual([zhPunctName])
      }
    }
    expect(formatLocalizedMentionToken('todo', '阶段一：调研', 'zh-CN')).toBe('@待办:"阶段一：调研"')
    expect(parseProjectMentions('确认@待办:"阶段一：调研"！')[0]?.target).toBe('阶段一：调研')
  })
})
