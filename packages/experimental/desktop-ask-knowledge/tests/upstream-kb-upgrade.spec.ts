/**
 * Integration and negative-control tests for upstream octopus-kb (6be89dc) desktop upgrades:
 * 1. Explicit multi-term match='all'|'any' retrieval & cursor binding
 * 2. Bounded 0-hit navigation outlines, lookup('INDEX'), and wiki neighbors
 * 3. Single-document deletion with local wiki coverage_status='source-removed' marking
 */

import { afterEach, describe, expect, it } from 'vitest'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { access, mkdir, readFile, symlink, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { createToolResultMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { bootOverlay } from './helpers/boot.ts'
import { PROCESS_INTEGRATION_TIMEOUT } from './helpers/process-integration-timeout.ts'
import {
  indexLibraryVault,
  lookupLibraryWiki,
  parseLibraryNavigation,
  parseLibraryNeighbors,
  searchLibraryPassages,
} from '../src/document-retrieve.ts'
import { DocumentId } from '../src/document-types.ts'
import { runSidecar } from '../src/sidecar.ts'
import { createDocumentViewFile, storeSourceOriginal } from '../src/source-store.ts'
import { lookupLibraryTerm, retrieveLibraryBundle } from '../src/retrieve.ts'
import { resolveResultBounds } from '../src/result-bounds.ts'
import { currentTurnOf, registerAskKnowledgeTools } from '../src/tools.ts'
import type DesktopAskKnowledge from '../src/index.ts'

const signal = new AbortController().signal
const cleanups: Array<() => Promise<void> | void> = []
let callSeq = 0

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.()
})

function agentWith(session: Session): Agent {
  return { id: session.id, session } as never
}

async function bootWithPython() {
  const started = await bootOverlay({ sessions: true, tools: true, pythonSidecar: true })
  cleanups.push(() => started.fiber.dispose())
  return started
}

async function executeTool(ctx: Context, name: string, args: unknown, agent?: Agent) {
  const callId = ToolCallId(`up-${++callSeq}`)
  const session = agent?.session
  const turn = currentTurnOf(ctx, session)
  const call = session?.append('tool/call', { turn, step: 1, callId, name, arguments: JSON.stringify(args) })
  const result = await ctx.tools.execute({ signal, callId, name, arguments: args, ...agent === undefined ? {} : { agent } })
  if (session && call) {
    session.append('tool/result', {
      turn,
      step: 1,
      message: createToolResultMessage({ callId, content: result.content, isError: result.isError }),
    }, { surfaceOp: 'append', sourceEventSeqs: [call.seq] })
  }
  return result
}

describe('upstream octopus-kb (6be89dc) desktop upgrades', { timeout: PROCESS_INTEGRATION_TIMEOUT }, () => {
  it('supports multi-term match=all|any on vendored retrieve-bundle with NFKC folding', async () => {
    const { ctx, root, sidecarHome } = await bootWithPython()
    const lib = await ctx.askKnowledge.createLibrary({ displayName: '多词项语义库' })
    const vault = join(root, 'knowledge-bases', 'libraries', lib.id)
    const config = { sidecarRuntimePath: sidecarHome }

    await mkdir(join(vault, 'wiki'), { recursive: true })
    await mkdir(join(vault, 'raw'), { recursive: true })
    await writeFile(
      join(vault, 'wiki', 'both.md'),
      '---\ntitle: 生态工程\nrole: concept\n---\n\n生态位与工程方案同时出现在本页，包含\u2f00\u2f7c\u2f00\u2f29细则。\n',
      'utf8',
    )
    await writeFile(
      join(vault, 'wiki', 'only-one.md'),
      '---\ntitle: 单一主题\nrole: concept\n---\n\n本页只讨论生态位，没有另一词项。\n',
      'utf8',
    )
    await writeFile(
      join(vault, 'raw', 'both-raw.md'),
      '---\ntitle: 原文双词\nrole: raw_source\n---\n\n原文同时提及生态位和工程以及\u2f00\u2f7c\u2f00\u2f29。\n',
      'utf8',
    )

    // Default terms mode uses match='all' and preserves NFKC Kangxi radical folding
    const allRes = await runSidecar(config, {
      command: 'retrieve-bundle',
      vault,
      terms: ['生态位', '一老一小'],
    })
    expect(allRes.ok).toBe(true)
    expect(allRes.match).toBe('all')
    expect(allRes.terms).toEqual(['生态位', '一老一小'])
    const allItems = allRes.items as Array<{ path: string; reason: string; kind: string }>
    expect(allItems.some(item => item.path === 'wiki/both.md' && item.reason === 'term_match')).toBe(true)
    expect(allItems.some(item => item.path === 'wiki/only-one.md')).toBe(false)

    // Explicit match='any' returns both pages and ranks higher term-coverage first
    const anyRes = await runSidecar(config, {
      command: 'retrieve-bundle',
      vault,
      terms: ['生态位', '工程'],
      match: 'any',
    })
    expect(anyRes.ok).toBe(true)
    expect(anyRes.match).toBe('any')
    const anyConcepts = (anyRes.items as Array<{ path: string; kind: string }>).filter(item => item.kind === 'concept')
    expect(anyConcepts.map(item => item.path)).toEqual(['wiki/both.md', 'wiki/only-one.md'])

    // Negative control: mutually exclusive query + terms fails loud
    await expect(runSidecar(config, {
      command: 'retrieve-bundle',
      vault,
      query: '生态位',
      terms: ['工程'],
    })).rejects.toThrow()
  })

  it('enforces match=all vs match=any, term-coverage ranking, and cursor match binding in passage search and tools', async () => {
    const { ctx, root, sidecarHome } = await bootWithPython()
    const session = ctx.sessions.prepare(SessionId('ses-match-1'))
    ctx.sessions.enter(session)
    ctx.sessions.announce(session)
    const agent = agentWith(session)

    const lib = await ctx.askKnowledge.createLibrary({ displayName: '条款交集库' })
    const vault = join(root, 'knowledge-bases', 'libraries', lib.id)
    const config = { sidecarRuntimePath: sidecarHome }

    await mkdir(join(vault, 'wiki'), { recursive: true })
    await mkdir(join(vault, 'raw'), { recursive: true })
    await writeFile(
      join(vault, 'wiki', 'spam-single.md'),
      '# 单一词高频页\n\n采购 采购 采购 采购 采购 采购 采购 采购 采购 采购 采购 采购 只有采购。\n',
      'utf8',
    )
    await writeFile(
      join(vault, 'wiki', 'joint-clause.md'),
      '# 采购例外页\n\n政府采购在紧急救灾场景下适用例外审批条款。\n',
      'utf8',
    )
    await writeFile(
      join(vault, 'raw', 'doc-raw.md'),
      `# 第一章 总则\n\n采购 例外 ${'补充条文 '.repeat(80)}\n\n# 第二章 罚则\n\n采购 例外 罚则 ${'细则 '.repeat(80)}\n`,
      'utf8',
    )
    await indexLibraryVault(config, root, lib.id)
    await ctx.askKnowledge.attach({ libraryId: lib.id, sessionId: session.id })

    // match='any' ranks 2-term passage ahead of high-frequency 1-term passage
    const anyRes = await executeTool(ctx, 'ask_knowledge_retrieve', {
      terms: ['采购', '例外'],
      match: 'any',
    }, agent)
    expect(anyRes.isError).toBe(false)
    const anyVal = anyRes.value as { match?: string; items: Array<{ path: string }>; wikiAttemptId: string }
    expect(anyVal.match).toBe('any')
    expect(anyVal.items[0]?.path).toBe('wiki/joint-clause.md')
    expect(anyVal.items.some(item => item.path === 'wiki/spam-single.md')).toBe(true)

    // match='all' returns ONLY joint passage; never leaks single-term page
    const allRes = await executeTool(ctx, 'ask_knowledge_retrieve', {
      terms: ['采购', '例外'],
      match: 'all',
    }, agent)
    expect(allRes.isError).toBe(false)
    const allVal = allRes.value as { match?: string; items: Array<{ path: string }>; wikiAttemptId: string }
    expect(allVal.match).toBe('all')
    expect(allVal.items.map(item => item.path)).toEqual(['wiki/joint-clause.md'])

    // match='all' 0-hit NEVER degrades silently to match='any'
    const zeroAll = await executeTool(ctx, 'ask_knowledge_retrieve', {
      terms: ['采购', '完全不存在的条款'],
      match: 'all',
    }, agent)
    expect(zeroAll.isError).toBe(false)
    const zeroVal = zeroAll.value as { items: unknown[]; match?: string; navigation?: { wikiPages?: unknown[]; documents?: unknown[] } }
    expect(zeroVal.match).toBe('all')
    expect(zeroVal.items).toEqual([])
    expect(zeroVal.navigation?.wikiPages?.length).toBeGreaterThanOrEqual(2)
    expect(zeroVal.navigation?.documents?.length).toBe(1)

    // Cursor issued under match='all' cannot be replayed under match='any'
    const rawPage1 = await searchLibraryPassages(config, root, {
      libraryId: lib.id,
      queries: ['采购', '例外'],
      layer: 'raw',
      match: 'all',
      limit: 1,
      maxChars: 80,
    })
    expect(rawPage1.cursor).toBeTruthy()
    await expect(searchLibraryPassages(config, root, {
      libraryId: lib.id,
      queries: ['采购', '例外'],
      layer: 'raw',
      match: 'any',
      limit: 1,
      maxChars: 80,
      cursor: rawPage1.cursor!,
    })).rejects.toThrow()

    // Invalid match parameter fails loud in sidecar
    await expect(runSidecar(config, {
      command: 'passage-search',
      vault,
      queries: ['采购'],
      match: 'fuzzy',
    })).rejects.toThrow()
  })

  it('returns bounded navigation on 0-hit, lookup("INDEX"), and wiki neighbors without putting INDEX.md in search items', async () => {
    const { ctx, root, sidecarHome } = await bootWithPython()
    const session = ctx.sessions.prepare(SessionId('ses-nav-1'))
    ctx.sessions.enter(session)
    ctx.sessions.announce(session)
    const agent = agentWith(session)

    const lib = await ctx.askKnowledge.createLibrary({ displayName: '导航与邻接库' })
    const vault = join(root, 'knowledge-bases', 'libraries', lib.id)
    const config = { sidecarRuntimePath: sidecarHome }

    await mkdir(join(vault, 'wiki'), { recursive: true })
    await mkdir(join(vault, 'raw'), { recursive: true })
    await writeFile(
      join(vault, 'wiki', 'INDEX.md'),
      '# 主题索引\n\n- [[报销规范]]\n- [[审批流程]]\n\nINDEX_SECRET\n',
      'utf8',
    )
    await writeFile(
      join(vault, 'wiki', '报销规范.md'),
      '---\ntitle: 报销规范\nrole: concept\naliases: [差旅报销]\n---\n\n差旅报销须遵循 [[审批流程]]。\n',
      'utf8',
    )
    await writeFile(
      join(vault, 'wiki', '审批流程.md'),
      '---\ntitle: 审批流程\nrole: concept\n---\n\n主管在三日内完成审批。\n',
      'utf8',
    )
    await writeFile(
      join(vault, 'raw', 'handbook.md'),
      '# 第一章 报销范围\n\n住宿与交通费用。\n\n# 第二章 例外条款\n\n特殊情况由理事长特批。\n',
      'utf8',
    )
    await indexLibraryVault(config, root, lib.id)
    await ctx.askKnowledge.attach({ libraryId: lib.id, sessionId: session.id })

    // Searching operational INDEX text yields 0 items[] while providing bounded navigation
    const missRes = await executeTool(ctx, 'ask_knowledge_retrieve', { terms: ['INDEX_SECRET'] }, agent)
    expect(missRes.isError).toBe(false)
    const missVal = missRes.value as {
      items: unknown[]
      navigation?: {
        indexEntries?: string[]
        wikiPages?: Array<{ path: string; title: string; aliases?: string[] }>
        documents?: Array<{ path: string; headings: Array<{ title: string; passageId: string }> }>
      }
    }
    expect(missVal.items).toEqual([])
    expect(missVal.navigation?.indexEntries).toContain('报销规范')
    expect(missVal.navigation?.wikiPages?.some(page => page.path === 'wiki/报销规范.md')).toBe(true)
    expect(missVal.navigation?.documents?.[0]?.headings.map(h => h.title)).toEqual(['第一章 报销范围', '第二章 例外条款'])

    // ask_knowledge_lookup(term="INDEX") exposes wiki/INDEX.md + directory navigation
    const indexLookup = await executeTool(ctx, 'ask_knowledge_lookup', { term: 'INDEX' }, agent)
    expect(indexLookup.isError).toBe(false)
    const indexVal = indexLookup.value as {
      canonicalPath?: string
      text?: string
      navigation?: { documents?: Array<{ path: string }> }
    }
    expect(indexVal.canonicalPath).toBe('wiki/INDEX.md')
    expect(indexVal.text).toContain('报销规范')
    expect(indexVal.navigation?.documents?.[0]?.path).toBe('raw/handbook.md')

    // ask_knowledge_lookup on linked wiki page exposes outbound/inbound neighbors
    const expenseLookup = await executeTool(ctx, 'ask_knowledge_lookup', { term: '报销规范' }, agent)
    expect(expenseLookup.isError).toBe(false)
    const expenseVal = expenseLookup.value as { neighbors?: { inbound: string[]; outbound: string[] } }
    expect(expenseVal.neighbors?.outbound).toContain('wiki/审批流程.md')

    const approvalLookup = await lookupLibraryWiki(config, root, { libraryId: lib.id, term: '审批流程' })
    expect(approvalLookup.neighbors?.inbound).toContain('wiki/报销规范.md')

    // Parser helpers cover empty/malformed/valid branches cleanly
    expect(parseLibraryNavigation(null)).toBeUndefined()
    expect(parseLibraryNavigation({
      indexEntries: ['主题一', 123],
      wikiPages: [
        null,
        { path: 1 },
        { path: 'wiki/a.md', title: 'A', aliases: ['别名', 99], coverageStatus: 'source-removed' },
      ],
      documents: [
        null,
        { path: 1, title: 'Bad' },
        { path: 'raw/a.md', title: 'A', headings: [null, { title: 1, passageId: 'p0', startOffset: 0 }, { title: 'H1', passageId: 'p1', startOffset: 0 }] },
        { path: 'raw/b.md', title: 'B', headings: 'not-an-array' },
      ],
    })).toEqual({
      indexEntries: ['主题一'],
      wikiPages: [{ path: 'wiki/a.md', title: 'A', aliases: ['别名'], coverageStatus: 'source-removed' }],
      documents: [
        { path: 'raw/a.md', title: 'A', headings: [{ title: 'H1', passageId: 'p1', startOffset: 0 }] },
        { path: 'raw/b.md', title: 'B', headings: [] },
      ],
    })
    expect(parseLibraryNavigation({ wikiPages: [], documents: [], indexEntries: [] })).toBeUndefined()
    expect(parseLibraryNeighbors(null)).toBeUndefined()
    expect(parseLibraryNeighbors({ inbound: [], outbound: [] })).toBeUndefined()
    expect(parseLibraryNeighbors({ inbound: 'bad', outbound: ['wiki/b.md'] }))
      .toEqual({ inbound: [], outbound: ['wiki/b.md'] })
    expect(parseLibraryNeighbors({ inbound: ['wiki/a.md', 42], outbound: 'bad' }))
      .toEqual({ inbound: ['wiki/a.md'], outbound: [] })
    expect(parseLibraryNeighbors({ inbound: ['wiki/a.md', 42], outbound: ['wiki/b.md'] }))
      .toEqual({ inbound: ['wiki/a.md'], outbound: ['wiki/b.md'] })
  })

  it('drops optional navigation/neighbors when serialized tool payload budget is tight', async () => {
    const started = await bootOverlay({ sessions: true, tools: false, pythonSidecar: false })
    cleanups.push(() => started.fiber.dispose())
    const { ctx, sidecarHome } = started
    const ToolRuntime = (await import('@deepseek-ai/dsh-tools')).default
    const toolsFiber = ctx.plugin(ToolRuntime)
    await toolsFiber
    cleanups.push(() => toolsFiber.dispose())
    const session = ctx.sessions.prepare(SessionId('ses-tight-1'))
    ctx.sessions.enter(session)
    ctx.sessions.announce(session)
    const agent = agentWith(session)
    const lib = await ctx.askKnowledge.createLibrary({ displayName: '紧凑预算库' })
    await ctx.askKnowledge.attach({ libraryId: lib.id, sessionId: session.id })

    const disposeTools = registerAskKnowledgeTools(ctx, {
      search: async () => ({
        items: [],
        cursor: null,
        totalMatches: 0,
        generationId: 'g1',
        match: 'any',
        navigation: {
          documents: [{
            path: 'raw/huge.md',
            title: 'H'.repeat(600),
            headings: [{ title: 'T'.repeat(600), passageId: 'p1', startOffset: 0 }],
          }],
        },
        warnings: [],
        tokenEstimate: 100,
      }),
      read: async () => ({ items: [], cursor: null, totalMatches: 0, generationId: 'g1', warnings: [], tokenEstimate: 0 }),
      lookup: async () => ({
        term: '测试页',
        canonicalPath: 'wiki/测试页.md',
        text: '正文内容',
        neighbors: { inbound: ['wiki/' + 'a'.repeat(700) + '.md'], outbound: [] },
        navigation: { indexEntries: ['x'.repeat(700)] },
        warnings: [],
      }),
    }, undefined, { sidecarRuntimePath: sidecarHome, maxResultTokens: 900 })
    cleanups.push(disposeTools)

    const retrieveOut = await executeTool(ctx, 'ask_knowledge_retrieve', { terms: ['不存在'] }, agent)
    expect(retrieveOut.isError).toBe(false)
    expect((retrieveOut.value as { navigation?: unknown }).navigation).toBeUndefined()

    // mode='source' also preserves budget enforcement by dropping oversized navigation
    const wikiAttemptId = (retrieveOut.value as { wikiAttemptId?: string }).wikiAttemptId
    const sourceOut = await executeTool(ctx, 'ask_knowledge_retrieve', {
      terms: ['不存在'],
      mode: 'source',
      wikiAttemptId,
      fallbackReason: 'no-hit',
    }, agent)
    expect(sourceOut.isError).toBe(false)
    expect((sourceOut.value as { navigation?: unknown }).navigation).toBeUndefined()

    const lookupOut = await executeTool(ctx, 'ask_knowledge_lookup', { term: '测试页' }, agent)
    expect(lookupOut.isError).toBe(false)
    expect((lookupOut.value as { navigation?: unknown; neighbors?: unknown }).navigation).toBeUndefined()
    expect((lookupOut.value as { neighbors?: unknown }).neighbors).toBeUndefined()
  })

  it('deletes a single document cleanly, rotates index generation, marks citing wiki pages source-removed, and enforces negative controls', async () => {
    const { ctx, root, sidecarHome } = await bootWithPython()
    const config = { sidecarRuntimePath: sidecarHome }
    const libA = await ctx.askKnowledge.createLibrary({ displayName: '单文档删除测试库' })
    const libB = await ctx.askKnowledge.createLibrary({ displayName: '隔离对照库' })
    const vaultA = join(root, 'knowledge-bases', 'libraries', libA.id)

    const docAId = DocumentId('doc-alpha')
    const docBId = DocumentId('doc-beta')
    const storedA = await storeSourceOriginal(config, root, libA.id, 'alpha.md', Buffer.from('# Alpha\nALPHA_UNIQUE_TEXT\n'), docAId)
    const storedB = await storeSourceOriginal(config, root, libA.id, 'beta.md', Buffer.from('# Beta\nBETA_UNIQUE_TEXT\n'), docBId)
    const rawA = `raw/${docAId}-${storedA.revision.revisionId}.md`
    const rawB = `raw/${docBId}-${storedB.revision.revisionId}.md`
    await mkdir(join(vaultA, 'raw'), { recursive: true })
    await mkdir(join(vaultA, 'wiki'), { recursive: true })
    await writeFile(join(vaultA, rawA), `# Alpha\nALPHA_UNIQUE_TEXT ${'填充 '.repeat(120)}\n`, 'utf8')
    await writeFile(join(vaultA, rawB), '# Beta\nBETA_UNIQUE_TEXT\n', 'utf8')
    // Publish minimal document plans so library_text_files includes both raw documents
    const plansDir = join(vaultA, '.octopus-kb', 'document-plans')
    await mkdir(plansDir, { recursive: true })
    await writeFile(join(plansDir, `${createHash('sha256').update(docAId).digest('hex')}.json`), JSON.stringify({
      documentId: docAId, libraryId: libA.id, revisionId: storedA.revision.revisionId,
      rawPath: rawA, planHash: 'planhash-a', status: 'completed',
    }), 'utf8')
    await writeFile(join(plansDir, `${createHash('sha256').update(docBId).digest('hex')}.json`), JSON.stringify({
      documentId: docBId, libraryId: libA.id, revisionId: storedB.revision.revisionId,
      rawPath: rawB, planHash: 'planhash-b', status: 'completed',
    }), 'utf8')

    // Curated wiki pages: one citing docA, one linking to it, one citing docB
    await writeFile(
      join(vaultA, 'wiki', 'alpha-summary.md'),
      `---\ntitle: Alpha Summary\nrole: concept\ncitations:\n  - ${rawA}\ncoverage_status: wiki-ready\n---\n\n人工修订保留正文：Alpha 关键规则。\n`,
      'utf8',
    )
    await writeFile(
      join(vaultA, 'wiki', 'beta-summary.md'),
      `---\ntitle: Beta Summary\nrole: concept\ncitations:\n  - ${rawB}\ncoverage_status: wiki-ready\n---\n\nBeta 独立正文。\n`,
      'utf8',
    )
    const beforeIndex = await indexLibraryVault(config, root, libA.id)

    // Capture a pre-deletion cursor on docA
    const preSearch = await searchLibraryPassages(config, root, {
      libraryId: libA.id,
      queries: ['ALPHA_UNIQUE_TEXT'],
      layer: 'raw',
      maxChars: 40,
    })
    expect(preSearch.items.length).toBeGreaterThan(0)
    expect(preSearch.cursor).toBeTruthy()

    // Negative control: cross-library deletion must fail
    await expect(ctx.askKnowledgeDocuments!.deleteDocument(libB.id, docAId)).rejects.toThrow()

    // Delete docA through the Host remote documentAction ('delete')
    const provider = ctx.askKnowledge as DesktopAskKnowledge
    await provider.remoteDocumentAction({
      libraryId: libA.id,
      documentId: docAId,
      action: 'delete',
    })

    // docA is gone from documents list, raw directory, and search; docB stays intact
    const remainingDocs = await ctx.askKnowledgeDocuments!.listDocuments(libA.id)
    expect(remainingDocs.map(doc => doc.id)).toEqual([docBId])
    const afterAlpha = await searchLibraryPassages(config, root, { libraryId: libA.id, queries: ['ALPHA_UNIQUE_TEXT'], layer: 'raw' })
    expect(afterAlpha.items).toEqual([])
    expect(afterAlpha.generationId).not.toBe(beforeIndex.generationId)
    const afterBeta = await searchLibraryPassages(config, root, { libraryId: libA.id, queries: ['BETA_UNIQUE_TEXT'], layer: 'raw' })
    expect(afterBeta.items.length).toBeGreaterThan(0)

    // Pre-deletion cursor must be rejected as stale after generation rotation
    await expect(searchLibraryPassages(config, root, {
      libraryId: libA.id,
      queries: ['ALPHA_UNIQUE_TEXT'],
      layer: 'raw',
      cursor: preSearch.cursor!,
    })).rejects.toThrow()

    // Citing wiki page is marked coverage_status: source-removed while preserving prose; unrelated wiki stays wiki-ready
    const alphaWiki = await readFile(join(vaultA, 'wiki', 'alpha-summary.md'), 'utf8')
    expect(alphaWiki).toContain('coverage_status: source-removed')
    expect(alphaWiki).toContain(rawA)
    expect(alphaWiki).toContain('人工修订保留正文：Alpha 关键规则。')
    const betaWiki = await readFile(join(vaultA, 'wiki', 'beta-summary.md'), 'utf8')
    expect(betaWiki).toContain('coverage_status: wiki-ready')
    expect(betaWiki).not.toContain('source-removed')

    // Symlink negative control: symlinked wiki file citing docB is refused BEFORE deleting docB
    const outsideFile = join(root, 'outside-secret.md')
    await writeFile(outsideFile, `---\ncitations: [${rawB}]\n---\nSECRET\n`, 'utf8')
    await symlink(outsideFile, join(vaultA, 'wiki', 'evil-link.md'))
    await expect(ctx.askKnowledgeDocuments!.deleteDocument(libA.id, docBId)).rejects.toThrow()
    // docB must still exist because symlink refusal happened before SQLite mutation
    const stillThere = await ctx.askKnowledgeDocuments!.getDocument(libA.id, docBId)
    expect(stillThere?.id).toBe(docBId)

    // After removing the symlink, DocumentsServiceImpl.deleteDocument succeeds and returns impactedWikiPages
    await unlink(join(vaultA, 'wiki', 'evil-link.md'))
    const delB = await ctx.askKnowledgeDocuments!.deleteDocument(libA.id, docBId)
    expect(delB.ok).toBe(true)
    expect(delB.impactedWikiPages).toEqual(['wiki/beta-summary.md'])
  })

  it('enforces Codex review security and metadata invariants on deletion, views, proposals, and approvals', async () => {
    const { ctx, root, sidecarHome } = await bootWithPython()
    const config = { sidecarRuntimePath: sidecarHome }
    const lib = await ctx.askKnowledge.createLibrary({ displayName: '删除安全强化测试库' })
    const vault = join(root, 'knowledge-bases', 'libraries', lib.id)
    const provider = ctx.askKnowledge as DesktopAskKnowledge

    const docId = DocumentId('doc-sec-1')
    const stored = await storeSourceOriginal(config, root, lib.id, 'policy.md', Buffer.from('# Policy\nPOLICY_SEC_BODY\n'), docId)
    const rawPath = `raw/${docId}-${stored.revision.revisionId}.md`
    await mkdir(join(vault, 'raw'), { recursive: true })
    await mkdir(join(vault, 'wiki'), { recursive: true })
    await writeFile(join(vault, rawPath), '# Policy\nPOLICY_SEC_BODY\n', 'utf8')

    // Materialize hashed desktop preview files in .octopus-kb/document-views
    const previewOriginal = await createDocumentViewFile(vault, docId, 'policy.md', Buffer.from('preview-bytes'), signal)
    const previewText = await createDocumentViewFile(vault, docId, 'policy.md-text.txt', Buffer.from('preview-text'), signal)

    // P0 #1 negative control: path-bearing/unowned documentId must reject WITHOUT deleting anything
    const decoyDir = join(vault, '.octopus-kb', 'decoy-keep')
    await mkdir(decoyDir, { recursive: true })
    await writeFile(join(decoyDir, 'keep.txt'), 'KEEP', 'utf8')
    await expect(provider.remoteDocumentAction({
      libraryId: lib.id,
      documentId: DocumentId('../decoy-keep'),
      action: 'delete',
    })).rejects.toThrow()
    expect(await readFile(join(decoyDir, 'keep.txt'), 'utf8')).toBe('KEEP')

    // P0 #2 negative control: symlinked approvals directory refused BEFORE deleting doc from SQLite
    const plansDir = join(vault, '.octopus-kb', 'document-plans')
    await mkdir(plansDir, { recursive: true })
    const planHash = 'a'.repeat(64)
    await writeFile(join(plansDir, `${createHash('sha256').update(docId).digest('hex')}.json`), JSON.stringify({
      documentId: docId, libraryId: lib.id, revisionId: stored.revision.revisionId,
      rawPath, planHash, status: 'completed',
    }), 'utf8')
    const outsideApprovals = join(root, 'outside-approvals')
    await mkdir(outsideApprovals, { recursive: true })
    await writeFile(join(outsideApprovals, `${planHash}.json`), '{}', 'utf8')
    await symlink(outsideApprovals, join(plansDir, 'approvals'))
    await expect(provider.remoteDocumentAction({ libraryId: lib.id, documentId: docId, action: 'delete' })).rejects.toThrow()
    expect((await ctx.askKnowledgeDocuments!.getDocument(lib.id, docId))?.id).toBe(docId)
    expect(await readFile(join(outsideApprovals, `${planHash}.json`), 'utf8')).toBe('{}')
    await unlink(join(plansDir, 'approvals'))

    // P1 #4 & #5 setup: rich frontmatter wiki page (aliases, related_entities, inline citations, leading blank line)
    // plus a rejected proposal referencing this source that must NOT be resurrected by heal_page_meta_rejections
    await writeFile(
      join(vault, 'wiki', 'rich-page.md'),
      `---\ntitle: "Rich Policy"\ntype: concept\nrole: concept\naliases:\n  - "别名甲"\n  - "别名乙"\nrelated_entities:\n  - "关联实体甲"\ncitations: ["${rawPath}", "raw/keep,comma.md"]\nsummary: |\n  coverage_status: keep-inside-summary\nstale_sources: # previous sources\n# unindented comment inside stale_sources\n  # standalone comment before first list item\n    - "raw/older-source.md"\ncoverage_status: wiki-ready\n---\n\n\n保留前导空行与正文。\n`,
      'utf8',
    )
    const propsDir = join(vault, '.octopus-kb', 'proposals')
    const rejsDir = join(vault, '.octopus-kb', 'rejections')
    await mkdir(propsDir, { recursive: true })
    await mkdir(rejsDir, { recursive: true })
    const propId = `prop-${planHash.slice(0, 20)}-0`
    await writeFile(join(propsDir, `${propId}.json`), JSON.stringify({
      id: propId,
      source: { kind: 'raw_file', path: rawPath, sha256: '0'.repeat(64) },
      operations: [{
        op: 'create_page',
        path: 'wiki/resurrected.md',
        frontmatter: { title: 'Resurrected', type: 'concept' },
        body: 'Should never be created after deletion.',
      }],
    }), 'utf8')
    await writeFile(join(rejsDir, `${propId}.json`), JSON.stringify({
      id: propId,
      rule_id: 'schema.page_meta_invalid',
    }), 'utf8')
    await indexLibraryVault(config, root, lib.id)

    // Delete succeeds, removes hashed document-views, cleans proposals/rejections, and preserves frontmatter round-trip
    await provider.remoteDocumentAction({ libraryId: lib.id, documentId: docId, action: 'delete' })
    await expect(access(previewOriginal)).rejects.toThrow()
    await expect(access(previewText)).rejects.toThrow()

    const rewritten = await readFile(join(vault, 'wiki', 'rich-page.md'), 'utf8')
    expect(rewritten).toContain('coverage_status: source-removed')
    expect(rewritten).toContain('  coverage_status: keep-inside-summary')
    expect(rewritten).not.toContain('    - "raw/older-source.md"')
    expect(rewritten).not.toContain('# previous sources')
    expect(rewritten).toContain('  - "raw/older-source.md"')
    expect(rewritten).toContain(`  - "${rawPath}"`)
    expect(rewritten).toContain('---\n\n\n保留前导空行与正文。\n')

    // Read back through real lookup & search (triggers heal_page_meta_rejections too)
    // Also verify an unpublished raw file sharing the same title does NOT cause a lookup collision
    const unpubDocId = DocumentId('doc-unpub-collide')
    const unpubStored = await storeSourceOriginal(config, root, lib.id, 'collide.md', Buffer.from('# Rich Policy\nUNPUBLISHED\n'), unpubDocId)
    await writeFile(
      join(vault, 'raw', `${unpubDocId}-${unpubStored.revision.revisionId}.md`),
      '---\ntitle: "Rich Policy"\ntype: concept\nrole: concept\n---\n\nUNPUBLISHED RAW COLLISION\n',
      'utf8',
    )
    const lookedUp = await lookupLibraryWiki(config, root, { libraryId: lib.id, term: '别名甲' })
    expect(lookedUp.canonicalPath).toBe('wiki/rich-page.md')
    expect(lookedUp.coverageStatus).toBe('source-removed')
    expect(lookedUp.citations).toEqual([rawPath, 'raw/keep,comma.md'])
    const lookedUpTitle = await lookupLibraryWiki(config, root, { libraryId: lib.id, term: 'Rich Policy' })
    expect(lookedUpTitle.canonicalPath).toBe('wiki/rich-page.md')
    // Rejected proposal from deleted source must NOT be resurrected
    await expect(access(join(vault, 'wiki', 'resurrected.md'))).rejects.toThrow()

    // Phase-1 tombstone healer regression test:
    // Positive control: a schema-valid rejected proposal for a healthy published source IS healed on lookup.
    const docHealthy = DocumentId('doc-heal-healthy')
    const healthyRawText = `# Healthy Source\n${'filler '.repeat(700)}\n## Second Section\nPlainToken99\n`
    const storedHealthy = await storeSourceOriginal(config, root, lib.id, 'healthy.md', Buffer.from(healthyRawText), docHealthy)
    const healthyRawPath = `raw/${docHealthy}-${storedHealthy.revision.revisionId}.md`
    await writeFile(join(vault, healthyRawPath), healthyRawText, 'utf8')
    await writeFile(join(plansDir, `${createHash('sha256').update(docHealthy).digest('hex')}.json`), JSON.stringify({
      documentId: docHealthy, libraryId: lib.id, revisionId: storedHealthy.revision.revisionId,
      rawPath: healthyRawPath, planHash: 'd'.repeat(64), status: 'completed',
    }), 'utf8')
    const makeHealProposal = (id: string, targetWikiPath: string, title: string, sourceRawPath: string, sourceText: string) => ({
      id,
      created_at: '2026-12-13T00:00:00Z',
      status: 'pending',
      source: { kind: 'raw_file', path: sourceRawPath, sha256: createHash('sha256').update(sourceText).digest('hex') },
      produced_by: { provider_profile: 'default', model: 'deepseek-chat', prompt_version: 'test-v1' },
      operations: [{
        op: 'create_page',
        path: targetWikiPath,
        frontmatter: { title, type: 'concept', lang: 'zh' },
        body: 'Valid healed body.\n',
        rationale: 'Summarize source policy.',
        confidence: 0.9,
        source_span: { path: sourceRawPath, start_line: 1, end_line: 2 },
      }],
    })
    const makeHealRejection = (proposal: Record<string, unknown>) => ({
      ...proposal,
      rule_id: 'schema.page_meta_invalid',
      rule_results: [{ rule_id: 'schema.page_meta_invalid', verdict: 'reject' }],
    })
    const healthyProp = makeHealProposal('prop-heal-ok', 'wiki/healthy-healed.md', 'Healthy Healed', healthyRawPath, healthyRawText)
    await writeFile(join(propsDir, 'prop-heal-ok.json'), JSON.stringify(healthyProp), 'utf8')
    await writeFile(join(rejsDir, 'prop-heal-ok.json'), JSON.stringify(makeHealRejection(healthyProp)), 'utf8')

    // Negative control (Phase-1 window): document tombstoned as 'deleted' while raw + proposal + rejection remain on disk.
    const docTomb = DocumentId('doc-heal-tomb')
    const tombRawText = '# Tombstone Source\nTOMB_HEAL_BODY\n'
    const storedTomb = await storeSourceOriginal(config, root, lib.id, 'tomb.md', Buffer.from(tombRawText), docTomb)
    const tombRawPath = `raw/${docTomb}-${storedTomb.revision.revisionId}.md`
    await writeFile(join(vault, tombRawPath), tombRawText, 'utf8')
    await writeFile(join(plansDir, `${createHash('sha256').update(docTomb).digest('hex')}.json`), JSON.stringify({
      documentId: docTomb, libraryId: lib.id, revisionId: storedTomb.revision.revisionId,
      rawPath: tombRawPath, planHash: 'e'.repeat(64), status: 'completed',
    }), 'utf8')
    const tombProp = makeHealProposal('prop-heal-tomb', 'wiki/phase1-tombstone-healed.md', 'Tombstone Healed', tombRawPath, tombRawText)
    await writeFile(join(propsDir, 'prop-heal-tomb.json'), JSON.stringify(tombProp), 'utf8')
    await writeFile(join(rejsDir, 'prop-heal-tomb.json'), JSON.stringify(makeHealRejection(tombProp)), 'utf8')
    const sqlite = new DatabaseSync(join(vault, '.octopus-kb', 'documents.sqlite'))
    try {
      sqlite.prepare("UPDATE documents SET status = 'deleted' WHERE document_id = ?").run(docTomb)
    } finally {
      sqlite.close()
    }

    // Trigger lookup (which runs heal_page_meta_rejections under commit_lock)
    await lookupLibraryWiki(config, root, { libraryId: lib.id, term: 'Healthy Healed' })
    expect(await readFile(join(vault, 'wiki', 'healthy-healed.md'), 'utf8')).toContain('Valid healed body.')
    await expect(access(join(vault, 'wiki', 'phase1-tombstone-healed.md'))).rejects.toThrow()

    // Shared-rawPath two-plan tombstone healer regression test:
    // Even when a surviving plan keeps the shared rawPath eligible, a tombstoned plan's proposal must NOT be healed.
    const docSharedTomb = DocumentId('doc-shared-heal-tomb')
    const docSharedAlive = DocumentId('doc-shared-heal-alive')
    const sharedHealRaw = 'raw/shared-heal.md'
    const sharedHealText = '# Shared Heal Source\nSHARED_HEAL_BODY\n'
    await writeFile(join(vault, sharedHealRaw), sharedHealText, 'utf8')
    const storedST = await storeSourceOriginal(config, root, lib.id, 'st.md', Buffer.from(sharedHealText), docSharedTomb)
    const storedSA = await storeSourceOriginal(config, root, lib.id, 'sa.md', Buffer.from(sharedHealText), docSharedAlive)
    const tombPlanHash = '1'.repeat(64)
    const alivePlanHash = '2'.repeat(64)
    await writeFile(join(plansDir, `${createHash('sha256').update(docSharedTomb).digest('hex')}.json`), JSON.stringify({
      documentId: docSharedTomb, libraryId: lib.id, revisionId: storedST.revision.revisionId,
      rawPath: sharedHealRaw, planHash: tombPlanHash, status: 'completed',
    }), 'utf8')
    await writeFile(join(plansDir, `${createHash('sha256').update(docSharedAlive).digest('hex')}.json`), JSON.stringify({
      documentId: docSharedAlive, libraryId: lib.id, revisionId: storedSA.revision.revisionId,
      rawPath: sharedHealRaw, planHash: alivePlanHash, status: 'completed',
    }), 'utf8')
    const sharedTombId = `prop-${tombPlanHash.slice(0, 20)}-0`
    const sharedAliveId = `prop-${alivePlanHash.slice(0, 20)}-0`
    const sharedTombProp = makeHealProposal(sharedTombId, 'wiki/shared-tomb-healed.md', 'Shared Tomb Healed', sharedHealRaw, sharedHealText)
    const sharedAliveProp = makeHealProposal(sharedAliveId, 'wiki/shared-alive-healed.md', 'Shared Alive Healed', sharedHealRaw, sharedHealText)
    await writeFile(join(propsDir, `${sharedTombId}.json`), JSON.stringify(sharedTombProp), 'utf8')
    await writeFile(join(rejsDir, `${sharedTombId}.json`), JSON.stringify(makeHealRejection(sharedTombProp)), 'utf8')
    await writeFile(join(propsDir, `${sharedAliveId}.json`), JSON.stringify(sharedAliveProp), 'utf8')
    await writeFile(join(rejsDir, `${sharedAliveId}.json`), JSON.stringify(makeHealRejection(sharedAliveProp)), 'utf8')
    const sqliteShared = new DatabaseSync(join(vault, '.octopus-kb', 'documents.sqlite'))
    try {
      sqliteShared.prepare("UPDATE documents SET status = 'deleted' WHERE document_id = ?").run(docSharedTomb)
    } finally {
      sqliteShared.close()
    }
    await lookupLibraryWiki(config, root, { libraryId: lib.id, term: 'Shared Alive Healed' })
    expect(await readFile(join(vault, 'wiki', 'shared-alive-healed.md'), 'utf8')).toContain('Valid healed body.')
    await expect(access(join(vault, 'wiki', 'shared-tomb-healed.md'))).rejects.toThrow()

    // Non-blocking commit_lock + active SQLite write transaction regression test:
    // Optional healing skips cleanly and lookup/retrieve-bundle read without writing SQLite
    // while another process holds both commit_lock and BEGIN IMMEDIATE.
    const blockedProp = makeHealProposal('prop-heal-locked', 'wiki/locked-healed.md', 'Locked Healed', healthyRawPath, healthyRawText)
    await writeFile(join(propsDir, 'prop-heal-locked.json'), JSON.stringify(blockedProp), 'utf8')
    await writeFile(join(rejsDir, 'prop-heal-locked.json'), JSON.stringify(makeHealRejection(blockedProp)), 'utf8')
    const pyDir = join(import.meta.dirname, '..', 'python')
    const pyBin = process.env.ASK_KNOWLEDGE_PYTHON
      || (existsSync('/opt/homebrew/bin/python3')
        ? '/opt/homebrew/bin/python3'
        : existsSync('/usr/local/bin/python3')
          ? '/usr/local/bin/python3'
          : 'python3')
    const lockHolder = spawn(pyBin, [
      '-c',
      'import sqlite3, sys; from pathlib import Path; sys.path.insert(0, sys.argv[1]); ' +
      'from documents.commit_lock import commit_lock\n' +
      'vault = Path(sys.argv[2])\n' +
      'with commit_lock(vault):\n' +
      '    con = sqlite3.connect(str(vault / ".octopus-kb" / "documents.sqlite"), timeout=5.0)\n' +
      '    con.execute("BEGIN IMMEDIATE")\n' +
      '    print("LOCKED", flush=True)\n' +
      '    sys.stdin.read()\n' +
      '    con.rollback()\n' +
      '    con.close()\n',
      pyDir,
      vault,
    ], { stdio: ['pipe', 'pipe', 'pipe'] })
    try {
      await new Promise<void>((resolve, reject) => {
        let buf = ''
        lockHolder.stdout.on('data', (chunk: Buffer) => {
          buf += chunk.toString('utf8')
          if (buf.includes('LOCKED')) resolve()
        })
        lockHolder.on('error', reject)
        lockHolder.on('exit', (code) => {
          if (!buf.includes('LOCKED')) reject(new Error(`lockHolder exited early: ${code}`))
        })
      })
      // Named lookup, INDEX lookup, and plain-Markdown retrieve-bundle all return promptly without blocking
      const lockedLookup = await lookupLibraryWiki(config, root, { libraryId: lib.id, term: 'Healthy Healed' })
      expect(lockedLookup.canonicalPath).toBe('wiki/healthy-healed.md')
      const lockedIndex = await lookupLibraryWiki(config, root, { libraryId: lib.id, term: 'INDEX' })
      expect(lockedIndex.canonicalPath).toBe('wiki/INDEX.md')
      expect(lockedIndex.navigation?.wikiPages?.length ?? 0).toBeGreaterThan(0)
      // Plain Markdown past char 4,000 without role: raw_source still matches via in-memory passage search,
      // and match='all' strictly enforces same-passage matching under contention.
      const lockedPlainRetrieve = await retrieveLibraryBundle(
        config,
        root,
        lib.id,
        ['PlainToken99'],
        resolveResultBounds({}),
      )
      expect(lockedPlainRetrieve.items.some(item => item.path === healthyRawPath)).toBe(true)
      await expect(retrieveLibraryBundle(
        config,
        root,
        lib.id,
        ['Healthy Source', 'PlainToken99'],
        resolveResultBounds({}),
        undefined,
        'all',
      )).rejects.toThrow('ask-knowledge/no-hit')
      const lockedSamePassage = await retrieveLibraryBundle(
        config,
        root,
        lib.id,
        ['Second Section', 'PlainToken99'],
        resolveResultBounds({}),
        undefined,
        'all',
      )
      expect(lockedSamePassage.items.some(item => item.path === healthyRawPath)).toBe(true)
      await expect(access(join(vault, 'wiki', 'locked-healed.md'))).rejects.toThrow()
    } finally {
      lockHolder.stdin.end()
      await new Promise<void>((resolve) => {
        lockHolder.once('exit', () => {
          resolve()
        })
      })
    }
    // Once the lock is released, lookup heals the queued proposal normally
    await lookupLibraryWiki(config, root, { libraryId: lib.id, term: 'Locked Healed' })
    expect(await readFile(join(vault, 'wiki', 'locked-healed.md'), 'utf8')).toContain('Valid healed body.')

    // P1 #3: Shared source directory (including nested descendant subdir) & shared rawPath preserve surviving files
    const docShared1 = DocumentId('doc-shared-1')
    const docShared2 = DocumentId('doc-shared-2')
    const sharedDirRel = '.octopus-kb/sources/shared-bucket'
    await mkdir(join(vault, sharedDirRel, 'nested'), { recursive: true })
    await writeFile(join(vault, sharedDirRel, 'obj-1'), 'bytes-1', 'utf8')
    await writeFile(join(vault, sharedDirRel, 'nested', 'obj-2'), 'bytes-2', 'utf8')
    await writeFile(join(vault, 'raw', 'shared-text.md'), '# Shared\nSHARED_TEXT_KEEP\n', 'utf8')
    const sha1 = createHash('sha256').update('bytes-1').digest('hex')
    const sha2 = createHash('sha256').update('bytes-2').digest('hex')
    await runSidecar(config, {
      command: 'register-source-revision', vault, libraryId: lib.id,
      documentId: docShared1, filename: 's1.md', sha256: sha1, byteLength: 7, objectPath: `${sharedDirRel}/obj-1`,
    })
    await runSidecar(config, {
      command: 'register-source-revision', vault, libraryId: lib.id,
      documentId: docShared2, filename: 's2.md', sha256: sha2, byteLength: 7, objectPath: `${sharedDirRel}/nested/obj-2`,
    })
    await writeFile(join(plansDir, `${createHash('sha256').update(docShared1).digest('hex')}.json`), JSON.stringify({
      documentId: docShared1, libraryId: lib.id, revisionId: 'rev-s1',
      rawPath: 'raw/shared-text.md', planHash: 'b'.repeat(64), status: 'completed',
    }), 'utf8')
    await writeFile(join(plansDir, `${createHash('sha256').update(docShared2).digest('hex')}.json`), JSON.stringify({
      documentId: docShared2, libraryId: lib.id, revisionId: 'rev-s2',
      rawPath: 'raw/shared-text.md', planHash: 'c'.repeat(64), status: 'completed',
    }), 'utf8')
    await ctx.askKnowledgeDocuments!.deleteDocument(lib.id, docShared1)
    // obj-1 removed, while surviving docShared2's nested/obj-2 and shared raw/shared-text.md remain intact
    await expect(access(join(vault, sharedDirRel, 'obj-1'))).rejects.toThrow()
    expect(await readFile(join(vault, sharedDirRel, 'nested', 'obj-2'), 'utf8')).toBe('bytes-2')
    expect(await readFile(join(vault, 'raw', 'shared-text.md'), 'utf8')).toContain('SHARED_TEXT_KEEP')
  })

  it('enforces Codex review retrieval invariants: tiered diversity, empty-wiki cursors, large INDEX fitting, LOG exclusion, and strict sidecar validation', async () => {
    const { ctx, root, sidecarHome } = await bootWithPython()
    const config = { sidecarRuntimePath: sidecarHome }
    const lib = await ctx.askKnowledge.createLibrary({ displayName: '检索不变量测试库' })
    const vault = join(root, 'knowledge-bases', 'libraries', lib.id)
    await mkdir(join(vault, 'raw'), { recursive: true })
    await mkdir(join(vault, 'wiki'), { recursive: true })

    // 4 distinct 2-term sections in doc1 + 1 single-term section in doc2 -> coverage order must stay 2,2,2,2,1
    await writeFile(
      join(vault, 'raw', 'doc1.md'),
      [
        '# 第一节\n青禾 审批 要点一。',
        '# 第二节\n青禾 审批 要点二。',
        '# 第三节\n青禾 审批 要点三。',
        '# 第四节\n青禾 审批 要点四。',
      ].join('\n\n'),
      'utf8',
    )
    await writeFile(
      join(vault, 'raw', 'doc2.md'),
      '# 单项命中\n青禾 单独说明。',
      'utf8',
    )
    // Operational LOG.md / log.md must never appear in items[] or navigation.wikiPages
    await writeFile(join(vault, 'wiki', 'LOG.md'), '# Log\nLOG_SECRET_TOKEN\n', 'utf8')
    await writeFile(join(vault, 'wiki', 'log.md'), '# Lowercase Log\nLOG_LOWER_TOKEN\n', 'utf8')
    await indexLibraryVault(config, root, lib.id)

    const tiered = await searchLibraryPassages(config, root, {
      libraryId: lib.id,
      queries: ['青禾', '审批'],
      layer: 'raw',
      match: 'any',
      limit: 6,
    })
    const coverages = tiered.items.map(item => Number(item.text.includes('青禾')) + Number(item.text.includes('审批')))
    expect(coverages.slice(0, 4)).toEqual([2, 2, 2, 2])
    expect(coverages[4]).toBe(1)

    // Empty-wiki branch must reject stale/mismatched cursors before returning 0-hit navigation
    const rawPage = await searchLibraryPassages(config, root, {
      libraryId: lib.id,
      queries: ['青禾'],
      layer: 'raw',
      maxChars: 30,
    })
    expect(rawPage.cursor).toBeTruthy()
    await expect(searchLibraryPassages(config, root, {
      libraryId: lib.id,
      queries: ['青禾'],
      layer: 'wiki',
      cursor: rawPage.cursor!,
    })).rejects.toThrow()

    // Operational logs excluded from items[] and navigation
    const logMiss = await searchLibraryPassages(config, root, {
      libraryId: lib.id,
      queries: ['LOG_SECRET_TOKEN'],
      layer: 'wiki',
    })
    expect(logMiss.items).toEqual([])
    expect(logMiss.navigation?.wikiPages ?? []).toEqual([])

    // P1 #9: Large INDEX.md with 300 long-title wikilinks returns real text AND strictly advances cursor at maxBytes=2000
    const manyLinks = Array.from({ length: 300 }, (_, i) => `- [[长标题专项合规管理办法与年度报销细则_${String(i).padStart(3, '0')}]]`).join('\n')
    await writeFile(join(vault, 'wiki', 'INDEX.md'), `# 总目录\n\n${manyLinks}\n`, 'utf8')
    const bounds = resolveResultBounds({ maxTokens: 6000, maxChars: 24_000, maxItems: 12 })
    const idxEn = await lookupLibraryTerm(config, root, lib.id, 'INDEX', bounds)
    expect(idxEn.canonicalPath).toBe('wiki/INDEX.md')
    expect(idxEn.text && idxEn.text.length > 0).toBe(true)
    if (idxEn.cursor) {
      const idxEnNext = await lookupLibraryTerm(config, root, lib.id, 'INDEX', bounds, idxEn.cursor)
      expect(idxEnNext.text && idxEnNext.text.length > 0).toBe(true)
      expect(idxEnNext.text).not.toBe(idxEn.text)
    }
    const idxZh = await lookupLibraryTerm(config, root, lib.id, '目录', bounds)
    expect(idxZh.canonicalPath).toBe('wiki/INDEX.md')
    expect(idxZh.text && idxZh.text.length > 0).toBe(true)

    // P1 #7 & P2 #1: Whitespace-only query with malformed cursor rejected; explicit null terms/queries/match rejected
    await expect(runSidecar(config, { command: 'passage-search', vault, queries: ['   '], cursor: 'bad-cursor' })).rejects.toThrow()
    await expect(runSidecar(config, { command: 'retrieve-bundle', vault, terms: 'AB' })).rejects.toThrow()
    await expect(runSidecar(config, { command: 'retrieve-bundle', vault, terms: [123] })).rejects.toThrow()
    await expect(runSidecar(config, { command: 'retrieve-bundle', vault, terms: null })).rejects.toThrow()
    await expect(runSidecar(config, { command: 'retrieve-bundle', vault, query: '青禾', match: null })).rejects.toThrow()
    await expect(runSidecar(config, { command: 'passage-search', vault, queries: 'AB' })).rejects.toThrow()
    await expect(runSidecar(config, { command: 'passage-search', vault, queries: null })).rejects.toThrow()
    await expect(runSidecar(config, { command: 'passage-search', vault, queries: ['青禾'], match: null })).rejects.toThrow()

    // P1 #8: Direct bundle with match='all' excludes related_entities/backlink expansions for both 1-term and 2-term queries,
    // and preserves Python Unicode casefold (Straße <-> STRASSE).
    await writeFile(
      join(vault, 'wiki', 'joint-concept.md'),
      '---\ntitle: 联合概念\ntype: concept\nrole: concept\nrelated_entities:\n  - 单项实体\n  - 无关实体\n---\n\n青禾 审批 规则见 [[单项实体]] 与 [[无关实体]]。\n',
      'utf8',
    )
    await writeFile(
      join(vault, 'wiki', 'single-entity.md'),
      '---\ntitle: 单项实体\ntype: entity\nrole: entity\n---\n\n仅包含青禾，不含另一词。\n',
      'utf8',
    )
    await writeFile(
      join(vault, 'wiki', 'unrelated-entity.md'),
      '---\ntitle: 无关实体\ntype: entity\nrole: entity\n---\n\n完全不包含关键词。\n',
      'utf8',
    )
    await writeFile(
      join(vault, 'wiki', 'strasse-policy.md'),
      '---\ntitle: Straße policy\ntype: concept\nrole: concept\n---\n\nStraße policy compliance rule.\n',
      'utf8',
    )
    const bundleAll = await retrieveLibraryBundle(config, root, lib.id, ['青禾', '审批'], bounds, signal, 'all')
    expect(bundleAll.items.length).toBeGreaterThan(0)
    expect(bundleAll.items.some(item => item.path === 'wiki/single-entity.md')).toBe(false)
    expect(bundleAll.items.some(item => item.path === 'wiki/unrelated-entity.md')).toBe(false)
    expect(bundleAll.items.every(item => item.text.includes('青禾') && item.text.includes('审批'))).toBe(true)

    const bundleSingleAll = await retrieveLibraryBundle(config, root, lib.id, ['青禾'], bounds, signal, 'all')
    expect(bundleSingleAll.items.some(item => item.path === 'wiki/unrelated-entity.md')).toBe(false)

    const bundleUnicode = await retrieveLibraryBundle(config, root, lib.id, ['STRASSE', 'policy'], bounds, signal, 'all')
    expect(bundleUnicode.items.some(item => item.path === 'wiki/strasse-policy.md')).toBe(true)

    // Filename-only raw_source recall alongside a matching wiki concept and a body-matching raw file
    // (赤狐 appears ONLY in the filename stem, NOT in frontmatter or body)
    await writeFile(
      join(vault, 'wiki', 'fox-concept.md'),
      '---\ntitle: 赤狐生态\ntype: concept\nrole: concept\n---\n\n赤狐生态概览。\n',
      'utf8',
    )
    await writeFile(
      join(vault, 'raw', '赤狐.md'),
      '---\nrole: raw_source\n---\n\n正文只描述栖息地特征，不出现物种名。\n',
      'utf8',
    )
    await writeFile(
      join(vault, 'raw', 'other-fox.md'),
      '# 观察记录\n野外监测站多次记录到赤狐活动。\n',
      'utf8',
    )
    await indexLibraryVault(config, root, lib.id)
    const foxSingle = await retrieveLibraryBundle(config, root, lib.id, ['赤狐'], bounds, signal)
    expect(foxSingle.items.some(item => item.path === 'wiki/fox-concept.md')).toBe(true)
    expect(foxSingle.items.some(item => item.path === 'raw/赤狐.md')).toBe(true)
    expect(foxSingle.items.some(item => item.path === 'raw/other-fox.md')).toBe(true)
    const foxExplicitAll = await retrieveLibraryBundle(config, root, lib.id, ['赤狐'], bounds, signal, 'all')
    expect(foxExplicitAll.items.some(item => item.path === 'wiki/fox-concept.md')).toBe(true)
    expect(foxExplicitAll.items.some(item => item.path === 'raw/赤狐.md')).toBe(true)
    expect(foxExplicitAll.items.some(item => item.path === 'raw/other-fox.md')).toBe(true)

    // Directory name in fallback section_title (sec == rel_path) must NOT satisfy indexed match='all' across split passages
    await mkdir(join(vault, 'raw', 'termalpha-dir'), { recursive: true })
    await writeFile(
      join(vault, 'raw', 'termalpha-dir', 'neutral.md'),
      `termalpha intro.\n${'pad '.repeat(450)}\ntermbeta conclusion.\n`,
      'utf8',
    )
    await indexLibraryVault(config, root, lib.id)
    const dirSplit = await searchLibraryPassages(config, root, {
      libraryId: lib.id,
      queries: ['termalpha', 'termbeta'],
      layer: 'raw',
      match: 'all',
    })
    expect(dirSplit.items).toEqual([])
  })
})
