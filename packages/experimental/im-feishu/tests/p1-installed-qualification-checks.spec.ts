/**
 * Process-free deterministic regression tests and static/runtime mechanical checks
 * for the installed Linux P1 qualification harnesses (`qualify-p1-project-workspace-installed.ts`
 * and `qualify-p1-v6-rollback-recovery.ts`).
 *
 * Covers:
 * - AST extraction + TypeScript compiler checking of every embedded ESM JavaScript block
 *   across both P1 installed scripts to catch undefined identifiers (`ReferenceError`),
 *   syntax errors, renamed exports, nonexistent client methods, and unused imports.
 * - Negative controls proving the checker rejects re-introduced `hoffApp` references,
 *   stale client method calls, nonexistent imports, and broken inline JS syntax.
 * - Real in-process Cordis `LlmRuntime.registerAdapter` validation of both embedded
 *   `MOCK_LLM_PLUGIN` scripts (plus negative control for the stale pre-fix `RbMockLlm`).
 * - Direct in-process execution of the actual embedded handoff delivery verifier,
 *   end-to-end report builder, and post-restart report builder extracted from
 *   `buildInstalledEndToEndScript` and `buildInstalledPostRestartScript`, plus the outer
 *   harness validators (`assertInstalledEndToEndReport` and `assertInstalledPostRestartReport`).
 */

import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { Context } from '@deepseek-ai/cordis'
import { CredentialAccessDeniedError, credentialRef } from '@deepseek-ai/dsh-credentials'
import LlmRuntime, { LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_NATIVE_ASSIGNMENT_WAIT_TIMEOUT_MS,
  assertInstalledEndToEndReport,
  assertInstalledPostRestartReport,
  buildInstalledEndToEndScript,
  buildInstalledPostRestartScript,
  resolveAdminClientTimeoutMs,
  resolveAssignmentSettleTimeoutMs,
  resolveBoundedTimeoutMs,
  resolveContainerCleanupTimeoutMs,
  resolveQualificationStageExecTimeoutMs,
} from './linux/qualify-p1-project-workspace-installed.ts'

const TESTS_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(TESTS_DIR, '../../../..')
const P1_INSTALLED_SCRIPT_PATH = join(TESTS_DIR, 'linux/qualify-p1-project-workspace-installed.ts')
const P1_ROLLBACK_SCRIPT_PATH = join(TESTS_DIR, 'linux/qualify-p1-v6-rollback-recovery.ts')

const INSTALLED_SPECIFIER_REWRITES: ReadonlyArray<readonly [string, string]> = [
  ['/opt/octopus/current/node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib/index.js', '@deepseek-ai/dsh-experimental-im-feishu'],
  ['/opt/octopus/current/node_modules/@deepseek-ai/dsh-llm/lib/index.js', '@deepseek-ai/dsh-llm'],
  ['/opt/octopus/current/node_modules/@deepseek-ai/dsh-credentials/lib/index.js', '@deepseek-ai/dsh-credentials'],
]

// Semantic TypeScript codes that denote real runtime failures or dead imports in embedded JS modules.
const RUNTIME_FAILURE_TS_CODES = new Set<number>([
  2300, // Duplicate identifier
  2304, // Cannot find name (e.g. ReferenceError: hoffApp is not defined)
  2305, // Module has no exported member
  2306, // File is not a module
  2307, // Cannot find module
  2339, // Property does not exist on type (e.g. removed client method)
  2349, // This expression is not callable
  2448, // Block-scoped variable used before its declaration
  2451, // Cannot redeclare block-scoped variable
  2454, // Variable is used before being assigned
  2551, // Property does not exist on type (did you mean...?)
  2552, // Cannot find name (did you mean...?)
  2554, // Expected N arguments, but got M
  2555, // Expected at least N arguments, but got M
  2614, // Module has no exported member (default vs named mismatch)
  2693, // Type only refers to a type, but is being used as a value
  2722, // Cannot invoke an object which is possibly 'undefined'
  6133, // Declared but its value is never read (catches stale unused imports)
  6192, // All imports in import declaration are unused
])

interface ExtractedEmbeddedScript {
  readonly fileTag: string
  readonly name: string
  readonly hostLine: number
  readonly code: string
}

interface EmbeddedScriptDiagnostic {
  readonly fileTag: string
  readonly scriptName: string
  readonly hostLine: number
  readonly blockLine: number
  readonly category: 'syntax' | 'semantic'
  readonly code: number
  readonly message: string
}

function renderTemplateForStaticCheck(sf: ts.SourceFile, node: ts.TemplateLiteral): string {
  if (ts.isNoSubstitutionTemplateLiteral(node)) return node.text
  let out = node.head.text
  for (const span of node.templateSpans) {
    const exprText = span.expression.getText(sf)
    if (/(?:PORT|TIMEOUT|MS)\b/i.test(exprText)) {
      out += '18445'
    } else {
      out += '"placeholder"'
    }
    out += span.literal.text
  }
  return out
}

function extractEmbeddedJsBlocks(filePath: string, sourceText: string): readonly ExtractedEmbeddedScript[] {
  const fileTag = filePath.split('/').pop() ?? filePath
  const sf = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true)
  const blocks: ExtractedEmbeddedScript[] = []
  const seenNodes = new Set<ts.Node>()

  const recordBlock = (name: string, node: ts.TemplateLiteral): void => {
    if (seenNodes.has(node)) return
    seenNodes.add(node)
    const hostLine = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
    blocks.push({ fileTag, name, hostLine, code: renderTemplateForStaticCheck(sf, node) })
  }

  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node)
      && ts.isIdentifier(node.name)
      && node.initializer !== undefined
      && ts.isTemplateLiteral(node.initializer)
    ) {
      const rendered = renderTemplateForStaticCheck(sf, node.initializer)
      if (/\b(?:import|export)\b/.test(rendered)) {
        recordBlock(node.name.text, node.initializer)
        return
      }
    }

    if (ts.isReturnStatement(node) && node.expression !== undefined && ts.isTemplateLiteral(node.expression)) {
      const rendered = renderTemplateForStaticCheck(sf, node.expression)
      if (/\b(?:import|export)\b/.test(rendered)) {
        let parent: ts.Node | undefined = node.parent
        let fnName = `return-L${sf.getLineAndCharacterOfPosition(node.expression.getStart(sf)).line + 1}`
        while (parent !== undefined) {
          if (ts.isFunctionDeclaration(parent) && parent.name !== undefined) {
            fnName = parent.name.text
            break
          }
          parent = parent.parent
        }
        recordBlock(fnName, node.expression)
        return
      }
    }

    if (ts.isCallExpression(node)) {
      const args = node.arguments
      for (let i = 0; i < args.length; i += 1) {
        const arg = args[i]
        if (arg === undefined) continue
        if (ts.isStringLiteral(arg) && arg.text === '-e' && i + 1 < args.length) {
          const next = args[i + 1]
          if (next !== undefined && ts.isTemplateLiteral(next)) {
            const line = sf.getLineAndCharacterOfPosition(next.getStart(sf)).line + 1
            recordBlock(`inline-e-L${line}`, next)
          }
        }
        if (ts.isArrayLiteralExpression(arg)) {
          for (let j = 0; j < arg.elements.length; j += 1) {
            const el = arg.elements[j]
            if (el !== undefined && ts.isStringLiteral(el) && el.text === '-e' && j + 1 < arg.elements.length) {
              const next = arg.elements[j + 1]
              if (next !== undefined && ts.isTemplateLiteral(next)) {
                const line = sf.getLineAndCharacterOfPosition(next.getStart(sf)).line + 1
                recordBlock(`inline-arr-e-L${line}`, next)
              }
            }
          }
        }
        if (ts.isTemplateLiteral(arg)) {
          const rendered = renderTemplateForStaticCheck(sf, arg)
          if (/\bexport\s+default\b/.test(rendered)) {
            const prev = i > 0 ? args[i - 1] : undefined
            const label = prev !== undefined && ts.isIdentifier(prev)
              ? prev.text
              : `embedded-esm-L${sf.getLineAndCharacterOfPosition(arg.getStart(sf)).line + 1}`
            recordBlock(label, arg)
          }
        }
      }
    }

    ts.forEachChild(node, visit)
  }

  visit(sf)
  return blocks
}

const baseTsConfig = ts.parseJsonConfigFileContent(
  ts.readConfigFile(join(REPO_ROOT, 'tsconfig.base.json'), filePath => ts.sys.readFile(filePath)).config,
  ts.sys,
  REPO_ROOT,
)

const sharedCheckOptions: ts.CompilerOptions = {
  ...baseTsConfig.options,
  composite: false,
  incremental: false,
  allowJs: true,
  checkJs: true,
  noEmit: true,
  strict: false,
  noImplicitAny: false,
  noImplicitOverride: false,
  skipLibCheck: true,
}

// Reuse parsed workspace SourceFiles and the previous ts.Program across checks so negative
// controls re-parse only mutated virtual embedded blocks instead of reloading the full workspace.
const diskSourceFileCache = new Map<string, ts.SourceFile | undefined>()
const baseCompilerHost = ts.createCompilerHost(sharedCheckOptions)
const origBaseGetSourceFile = baseCompilerHost.getSourceFile.bind(baseCompilerHost)
const origBaseFileExists = baseCompilerHost.fileExists.bind(baseCompilerHost)
let cachedProgram: ts.Program | undefined

function checkEmbeddedJsSources(
  inputs: ReadonlyArray<{ readonly filePath: string; readonly sourceText: string }>,
): {
  readonly blocks: readonly ExtractedEmbeddedScript[]
  readonly diagnostics: readonly EmbeddedScriptDiagnostic[]
} {
  const blocks: ExtractedEmbeddedScript[] = []
  const virtualEntries = new Map<string, { readonly block: ExtractedEmbeddedScript; readonly code: string; readonly lineOffset: number }>()

  for (const input of inputs) {
    const extracted = extractEmbeddedJsBlocks(input.filePath, input.sourceText)
    for (const block of extracted) {
      blocks.push(block)
      let rewritten = block.code
      for (const [installedSpec, workspaceSpec] of INSTALLED_SPECIFIER_REWRITES) {
        rewritten = rewritten.replaceAll(installedSpec, workspaceSpec)
      }
      const needsModuleHeader = !/\b(?:import|export)\b/.test(rewritten)
      const code = needsModuleHeader ? `export {};\n${rewritten}` : rewritten
      const safeTag = block.fileTag.replaceAll(/[^a-zA-Z0-9_-]/g, '_')
      const vpath = resolve(TESTS_DIR, `__virtual_${safeTag}_${block.name}_${block.hostLine}.mjs`)
      virtualEntries.set(vpath, { block, code, lineOffset: needsModuleHeader ? 1 : 0 })
    }
  }

  const host: ts.CompilerHost = {
    ...baseCompilerHost,
    getSourceFile(fileName, languageVersion, onError, shouldCreate) {
      const normalized = resolve(fileName)
      const virtual = virtualEntries.get(normalized)
      if (virtual !== undefined) {
        return ts.createSourceFile(fileName, virtual.code, languageVersion, true, ts.ScriptKind.JS)
      }
      if (diskSourceFileCache.has(normalized)) {
        return diskSourceFileCache.get(normalized)
      }
      const sf = origBaseGetSourceFile(fileName, languageVersion, onError, shouldCreate)
      diskSourceFileCache.set(normalized, sf)
      return sf
    },
    fileExists(fileName) {
      return virtualEntries.has(resolve(fileName)) || origBaseFileExists(fileName)
    },
  }

  const program = ts.createProgram([...virtualEntries.keys()], sharedCheckOptions, host, cachedProgram)
  cachedProgram = program
  const diagnostics: EmbeddedScriptDiagnostic[] = []

  for (const [vpath, entry] of virtualEntries) {
    const sf = program.getSourceFile(vpath)
    if (sf === undefined) continue
    for (const diag of program.getSyntacticDiagnostics(sf)) {
      const lc = diag.start !== undefined ? sf.getLineAndCharacterOfPosition(diag.start) : { line: 0 }
      diagnostics.push({
        fileTag: entry.block.fileTag,
        scriptName: entry.block.name,
        hostLine: entry.block.hostLine,
        blockLine: Math.max(1, lc.line + 1 - entry.lineOffset),
        category: 'syntax',
        code: diag.code,
        message: ts.flattenDiagnosticMessageText(diag.messageText, ' '),
      })
    }
    for (const diag of program.getSemanticDiagnostics(sf)) {
      if (!RUNTIME_FAILURE_TS_CODES.has(diag.code)) continue
      const lc = diag.start !== undefined ? sf.getLineAndCharacterOfPosition(diag.start) : { line: 0 }
      diagnostics.push({
        fileTag: entry.block.fileTag,
        scriptName: entry.block.name,
        hostLine: entry.block.hostLine,
        blockLine: Math.max(1, lc.line + 1 - entry.lineOffset),
        category: 'semantic',
        code: diag.code,
        message: ts.flattenDiagnosticMessageText(diag.messageText, ' '),
      })
    }
  }

  return { blocks, diagnostics }
}

interface MockPluginModule {
  readonly name: string
  readonly inject: readonly string[]
  readonly apply: (ctx: Context) => void
}

function loadEmbeddedMockLlmPlugin(code: string, filename: string): MockPluginModule {
  const transpiled = ts.transpileModule(code, {
    fileName: filename.replace(/\.mjs$/, '.js'),
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2024,
    },
  }).outputText

  const moduleRecord: { exports: Record<string, unknown> } = { exports: {} }
  const localRequire = (specifier: string): unknown => {
    if (specifier === '/opt/octopus/current/node_modules/@deepseek-ai/dsh-llm/lib/index.js') {
      return { LlmAdapter, ToolCallId }
    }
    if (specifier === '/opt/octopus/current/node_modules/@deepseek-ai/dsh-credentials/lib/index.js') {
      return { CredentialAccessDeniedError, credentialRef }
    }
    throw new Error(`Unexpected import '${specifier}' in ${filename}`)
  }

  const factory = vm.runInThisContext(
    `(function(exports, require, module) {\n${transpiled}\n})`,
    { filename },
  ) as (exports: Record<string, unknown>, req: (specifier: string) => unknown, mod: { exports: Record<string, unknown> }) => void
  factory(moduleRecord.exports, localRequire, moduleRecord)

  const { name, inject, apply } = moduleRecord.exports
  if (typeof name !== 'string' || !Array.isArray(inject) || typeof apply !== 'function') {
    throw new Error(`Embedded mock plugin '${filename}' did not export { name, inject, apply }`)
  }
  return {
    name,
    inject: inject.filter((item): item is string => typeof item === 'string'),
    apply: apply as (ctx: Context) => void,
  }
}

type EmbeddedRecordHelper = (input: Record<string, unknown>) => Record<string, unknown>

function extractEmbeddedFunctions<const K extends string>(
  scriptSource: string,
  functionNames: readonly K[],
  filename: string,
): Record<K, EmbeddedRecordHelper> {
  const sf = ts.createSourceFile(filename, scriptSource, ts.ScriptTarget.Latest, true)
  const wanted = new Set<string>(functionNames)
  const extracted: string[] = []
  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name !== undefined && wanted.has(stmt.name.text)) {
      extracted.push(stmt.getText(sf))
    }
  }
  if (extracted.length !== functionNames.length) {
    throw new Error(`Expected ${functionNames.length} embedded functions (${functionNames.join(', ')}) in ${filename}, found ${extracted.length}`)
  }
  const factory = vm.runInThisContext(
    `(function() {\n${extracted.join('\n\n')}\nreturn { ${functionNames.join(', ')} };\n})`,
    { filename },
  ) as () => Record<K, EmbeddedRecordHelper>
  return factory()
}

type EmbeddedAssignmentWaitFn = (
  deviceToken: string,
  projectCode: string,
  initial: Record<string, unknown>,
  waitOptions?: {
    readonly timeoutMs?: number
    readonly pollIntervalMs?: number
    readonly now?: () => number
    readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
    readonly signal?: AbortSignal
    readonly pollAssignment?: (assignmentId: string, signal?: AbortSignal) => Promise<Record<string, unknown>>
  },
) => Promise<Record<string, unknown>>

function extractEmbeddedAwaitAssignmentSettled(
  scriptSource: string,
  filename: string,
): EmbeddedAssignmentWaitFn {
  const sf = ts.createSourceFile(filename, scriptSource, ts.ScriptTarget.Latest, true)
  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === 'awaitAssignmentSettled') {
      const fnSource = stmt.getText(sf)
      const factory = vm.runInThisContext(
        `(function() {\n${fnSource}\nreturn awaitAssignmentSettled;\n})`,
        { filename },
      ) as () => EmbeddedAssignmentWaitFn
      return factory()
    }
  }
  throw new Error(`Expected top-level async function awaitAssignmentSettled in ${filename}`)
}

const VALID_DIGEST_A = 'a'.repeat(64)
const VALID_DIGEST_B = 'b'.repeat(64)
const VALID_ORCHARD_SHA = 'c'.repeat(64)
const VALID_CITE_SHA = 'd'.repeat(64)

function makeValidHandoffFixtures() {
  const primarySubmission = {
    handoffId: 'hnd-primary-01',
    sourceProjectCode: 'proj-alpha',
    destinationProjectCode: 'proj-beta',
    destinationAudienceScope: 'project_members',
    exportDigest: VALID_DIGEST_A,
    linkedPublicationId: 'pub-handoff-01',
  }
  const primaryApproval = {
    record: {
      publicationId: 'pub-handoff-01',
      state: 'sent',
      bindingDigest: VALID_DIGEST_A,
      summarySha256: VALID_DIGEST_A,
      taskId: 'handoff:hnd-primary-01',
      destinationChatId: 'project:proj-beta',
      approval: {
        decision: 'approve',
        approvedByMemberId: 'carol',
        bindingDigest: VALID_DIGEST_A,
      },
    },
  }
  const daveObservedPrimary = {
    handoffId: 'hnd-primary-01',
    status: 'delivered',
    deliveredAt: '2026-12-20T18:00:00.000Z',
    linkedPublicationId: 'pub-handoff-01',
    exportDigest: VALID_DIGEST_A,
    sourceProjectCode: 'proj-alpha',
    destinationProjectCode: 'proj-beta',
    destinationAudienceScope: 'project_members',
    selectedDeliverables: [{ relativePath: 'materials/orchard.md', sha256: VALID_ORCHARD_SHA }],
    permittedCitations: [{ sourcePath: 'raw/materials/orchard.md', sourceDigest: VALID_ORCHARD_SHA }],
  }

  const citeSubmission = {
    handoffId: 'hnd-cite-02',
    sourceProjectCode: 'proj-alpha',
    destinationProjectCode: 'proj-beta',
    destinationAudienceScope: 'project_members',
    exportDigest: VALID_DIGEST_B,
    linkedPublicationId: 'pub-handoff-02',
  }
  const citeApproval = {
    record: {
      publicationId: 'pub-handoff-02',
      state: 'sent',
      bindingDigest: VALID_DIGEST_B,
      summarySha256: VALID_DIGEST_B,
      taskId: 'handoff:hnd-cite-02',
      destinationChatId: 'project:proj-beta',
      approval: {
        decision: 'approve',
        approvedByMemberId: 'carol',
        bindingDigest: VALID_DIGEST_B,
      },
    },
  }
  const daveObservedCite = {
    handoffId: 'hnd-cite-02',
    status: 'delivered',
    deliveredAt: '2026-12-20T18:01:00.000Z',
    linkedPublicationId: 'pub-handoff-02',
    exportDigest: VALID_DIGEST_B,
    sourceProjectCode: 'proj-alpha',
    destinationProjectCode: 'proj-beta',
    destinationAudienceScope: 'project_members',
    selectedDeliverables: [{ relativePath: 'materials/handoff-cite.md', sha256: VALID_CITE_SHA }],
    permittedCitations: [{ sourcePath: 'materials/handoff-cite.md', sourceDigest: VALID_CITE_SHA }],
  }

  return {
    primarySubmission,
    primaryApproval,
    daveObservedPrimary,
    citeSubmission,
    citeApproval,
    daveObservedCite,
  }
}

function makeValidE2eReportInputs(
  deliveredHandoff: Record<string, unknown>,
  removedSourceHandoff: Record<string, unknown>,
) {
  return {
    projectReadiness: {
      planServiceMounted: true,
      vaultServiceMounted: true,
      kbProviderReady: true,
      confinedWorkerReady: true,
      standingTeamsQualified: true,
      supportedStandingTeams: ['document', 'case', 'comms'],
    },
    planRev: 4,
    kbHits: 1,
    employeeResultSummary: 'INSTALLED_EMP_OK:zinnia314:5719:UNPINNED_DENIED:PLAN_UPDATED',
    employeeExecutedTools: [
      'project_plan_query',
      'project_asset_pull',
      'project_kb_retrieve',
      'project_kb_read',
      'project_asset_push',
      'project_plan_mutate',
    ],
    standingTeamResults: {
      document: { pinnedSeats: 5 },
      case: { pinnedSeats: 5 },
      comms: { pinnedSeats: 5 },
    },
    concurrentModelCalls: 1,
    withdrawStatus: 'suppressed',
    personalCredBlockedCount: 2,
    deliveredHandoff,
    removedSourceHandoff,
    removedSourceHandoffDenied: 'SOURCE_UNAVAILABLE',
    alphaR1: 'rev-alpha-1',
    alphaR2: 'rev-alpha-2',
    betaR1: 'rev-beta-1',
    lateDownloadRevokedCleanly: true,
  }
}

function makeValidPostRestartInputs() {
  return {
    planRevision: 4,
    expectedPlanRevision: 4,
    cardAlpha1Status: 'review',
    cardAlpha1PrivateMetadataConcealed: true,
    kbHits: 1,
    alphaTarget: 'rev-alpha-1',
    expectedAlphaTarget: 'rev-alpha-1',
    allThreeStandingTeamsActive: true,
    betaTarget: 'rev-beta-1',
    expectedBetaTarget: 'rev-beta-1',
    mutateStillDisabled: true,
    revokedBobStatus: 401,
    recoveredCrashProjectCode: 'proj-beta',
    recoveredCrashTargetId: 'emp-beta',
    recoveredCrashRevisionId: 'rev-beta-1',
    recoveredCrashStatus: 'completed',
    recoveredCrashSummary: 'INSTALLED_CRASH_CAROL_OK:deepseek-flash',
    expectedCarolCrashSummary: 'INSTALLED_CRASH_CAROL_OK:deepseek-flash',
    totalCallsBeforeRestart: 15,
    totalCallsAfterRestart: 15,
    revokedAssignmentReadStatus: 403,
    revokedAssignmentReadCode: 'CAPABILITY_DISABLED',
    revokedAssignmentReplayStatus: 403,
    revokedAssignmentReplayCode: 'CAPABILITY_DISABLED',
    revokedAssignmentConcealedInList: true,
    recoveredCrashConcealedFromDaveStatus: 403,
    recoveredCrashConcealedFromDaveCode: 'NOT_PRIVATE_TASK_OWNER',
    recoveredCrashConcealedInDaveList: true,
    rollbackAuthorityCheckRevisionId: 'rev-alpha-1',
    rollbackAuthorityCheckSummary: 'INSTALLED_ROLLBACK_MUTATE_BLOCKED:LISTED=false:DENIED=true',
    rollbackAuthorityPlanUnchanged: true,
  }
}

describe('P1 installed Linux qualification embedded scripts and report checks', () => {
  it('validates every embedded JS block in both P1 installed scripts and catches stale references or syntax errors', () => {
    const installedSource = readFileSync(P1_INSTALLED_SCRIPT_PATH, 'utf8')
    const rollbackSource = readFileSync(P1_ROLLBACK_SCRIPT_PATH, 'utf8')

    // Check all 20 embedded blocks across both P1 installed scripts in one TypeScript program.
    const cleanCheck = checkEmbeddedJsSources([
      { filePath: P1_INSTALLED_SCRIPT_PATH, sourceText: installedSource },
      { filePath: P1_ROLLBACK_SCRIPT_PATH, sourceText: rollbackSource },
    ])
    const installedBlocks = cleanCheck.blocks.filter(b => b.fileTag === 'qualify-p1-project-workspace-installed.ts')
    const rollbackBlocks = cleanCheck.blocks.filter(b => b.fileTag === 'qualify-p1-v6-rollback-recovery.ts')

    expect(installedBlocks.length).toBe(7)
    expect(installedBlocks.map(b => b.name)).toEqual(
      expect.arrayContaining([
        'LOOPBACK_MODEL_SERVER_SCRIPT',
        'MOCK_LLM_PLUGIN',
        'buildInstalledPostRestartScript',
        'buildInstalledEndToEndScript',
      ]),
    )
    expect(rollbackBlocks.length).toBe(13)
    expect(rollbackBlocks.map(b => b.name)).toEqual(
      expect.arrayContaining(['MOCK_LLM_PLUGIN', 'v5TsdownCfg']),
    )
    expect(cleanCheck.diagnostics).toEqual([])

    // Negative control 1: exact regression that crashed the installed ARM64 run (`hoffApp` undefined).
    const withStaleHoffApp = installedSource.replace(
      'deliveredHandoff: verifiedHandoffDelivery,',
      'deliveredHandoff: hoffApp.handoff.status === \'delivered\',',
    )
    expect(withStaleHoffApp).not.toBe(installedSource)
    const hoffAppResult = checkEmbeddedJsSources([
      { filePath: P1_INSTALLED_SCRIPT_PATH, sourceText: withStaleHoffApp },
    ])
    expect(hoffAppResult.diagnostics.some(d => (
      d.scriptName === 'buildInstalledEndToEndScript'
      && d.category === 'semantic'
      && d.code === 2304
      && d.message.includes('hoffApp')
    ))).toBe(true)

    // Negative control 2: stale / removed client method call inside embedded end-to-end verifier.
    const withStaleClientMethod = installedSource.replace(
      'await client.readProjectHandoff(dave.deviceToken, hoffSub.handoffId);',
      'await client.removedHandoffFetchMethod(dave.deviceToken, hoffSub.handoffId);',
    )
    expect(withStaleClientMethod).not.toBe(installedSource)
    const staleMethodResult = checkEmbeddedJsSources([
      { filePath: P1_INSTALLED_SCRIPT_PATH, sourceText: withStaleClientMethod },
    ])
    expect(staleMethodResult.diagnostics.some(d => (
      d.scriptName === 'buildInstalledEndToEndScript'
      && d.category === 'semantic'
      && d.code === 2339
      && d.message.includes('removedHandoffFetchMethod')
    ))).toBe(true)

    // Negative control 3: stale / removed package export in rollback qualification inline block.
    const withStaleExport = rollbackSource.replace(
      'V6_CLOUD_RELEASE_MANIFEST_VERSIONS,',
      'V6_CLOUD_RELEASE_MANIFEST_VERSIONS,\n       NON_EXISTENT_V6_EXPORT,',
    )
    expect(withStaleExport).not.toBe(rollbackSource)
    const staleExportResult = checkEmbeddedJsSources([
      { filePath: P1_ROLLBACK_SCRIPT_PATH, sourceText: withStaleExport },
    ])
    expect(staleExportResult.diagnostics.some(d => (
      d.category === 'semantic'
      && d.code === 2305
      && d.message.includes('NON_EXISTENT_V6_EXPORT')
    ))).toBe(true)

    // Negative control 4: syntax error in an inline `-e` verifier block.
    const withSyntaxError = rollbackSource.replace(
      'console.log(JSON.stringify({ ok: Boolean(carolStatus?.tenantId) && oldBobDenied, oldBobDenied }));',
      'console.log(JSON.stringify({ ok: Boolean(carolStatus?.tenantId) && oldBobDenied, oldBobDenied ;;;',
    )
    expect(withSyntaxError).not.toBe(rollbackSource)
    const syntaxResult = checkEmbeddedJsSources([
      { filePath: P1_ROLLBACK_SCRIPT_PATH, sourceText: withSyntaxError },
    ])
    expect(syntaxResult.diagnostics.some(d => d.category === 'syntax')).toBe(true)
  }, 30_000)

  it('loads and registers both embedded MOCK_LLM_PLUGIN blocks through real LlmRuntime and rejects stale adapters', async () => {
    const installedBlocks = extractEmbeddedJsBlocks(
      P1_INSTALLED_SCRIPT_PATH,
      readFileSync(P1_INSTALLED_SCRIPT_PATH, 'utf8'),
    )
    const rollbackBlocks = extractEmbeddedJsBlocks(
      P1_ROLLBACK_SCRIPT_PATH,
      readFileSync(P1_ROLLBACK_SCRIPT_PATH, 'utf8'),
    )
    const installedMockCode = installedBlocks.find(b => b.name === 'MOCK_LLM_PLUGIN')?.code
    const rollbackMockCode = rollbackBlocks.find(b => b.name === 'MOCK_LLM_PLUGIN')?.code
    const loopbackServerCode = installedBlocks.find(b => b.name === 'LOOPBACK_MODEL_SERVER_SCRIPT')?.code
    expect(installedMockCode).toBeDefined()
    expect(rollbackMockCode).toBeDefined()
    expect(loopbackServerCode).toContain('/EXPECTED_REV=(\\d+)/')

    for (const [label, code] of [
      ['p1-installed-mock-llm.mjs', installedMockCode!],
      ['p1-rb-mock-llm.mjs', rollbackMockCode!],
    ] as const) {
      const ctx = new Context()
      await ctx.plugin(LlmRuntime)
      try {
        const plugin = loadEmbeddedMockLlmPlugin(code, label)
        expect(plugin.inject).toEqual(['llm'])
        plugin.apply(ctx)
        const models = await ctx.llm.listModels('deepseek-official')
        expect(models.length).toBeGreaterThan(0)
        expect(models.some(m => m.id === 'deepseek-flash')).toBe(true)
        if (label === 'p1-rb-mock-llm.mjs') {
          let streamedText = ''
          for await (const chunk of ctx.llm.stream({
            provider: 'deepseek-official',
            model: 'deepseek-flash',
            messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }],
          })) {
            if (chunk.type === 'text-delta') streamedText += chunk.text
          }
          expect(streamedText).toBe('RB_V6_OK')
        }
      } finally {
        await ctx.fiber.dispose()
      }
    }

    // Negative control: pre-fix RbMockLlm returning `{ id, label }` without extending LlmAdapter fails registration.
    const staleCtx = new Context()
    await staleCtx.plugin(LlmRuntime)
    try {
      const stalePlugin = loadEmbeddedMockLlmPlugin(
        `export const name = 'stale-rb-mock-llm';
         export const inject = ['llm'];
         class StaleRbMockLlm {
           providerInfo() {
             return { id: 'deepseek-official', label: 'Stale Label Only' };
           }
         }
         export function apply(ctx) {
           ctx.llm.registerAdapter(['deepseek-official'], new StaleRbMockLlm());
         }`,
        'stale-rb-mock-llm.mjs',
      )
      expect(() => { stalePlugin.apply(staleCtx) }).toThrow(/non-empty name/)
    } finally {
      await staleCtx.fiber.dispose()
    }
  })

  it('executes the actual embedded handoff delivery verifier and rejects wrong, unapproved, or undelivered observations', () => {
    const scriptSource = buildInstalledEndToEndScript({ adminClientTimeoutMs: 15_000 })
    expect(scriptSource).not.toMatch(/\bhoffApp\b/)
    expect(scriptSource).toContain('buildInstalledEndToEndReport(')

    const { assertDeliveredHandoffObservation, buildInstalledEndToEndReport } = extractEmbeddedFunctions(
      scriptSource,
      ['assertDeliveredHandoffObservation', 'buildInstalledEndToEndReport'],
      'p1-e2e-embedded-helpers.js',
    )
    const fx = makeValidHandoffFixtures()

    const primaryDelivery = assertDeliveredHandoffObservation({
      expectedHandoff: fx.primarySubmission,
      approvedPublication: fx.primaryApproval,
      observedHandoff: fx.daveObservedPrimary,
      expectedApproverMemberId: 'carol',
      expectedDeliverablePath: 'materials/orchard.md',
      expectedDeliverableSha256: VALID_ORCHARD_SHA,
    })
    const citeDelivery = assertDeliveredHandoffObservation({
      expectedHandoff: fx.citeSubmission,
      approvedPublication: fx.citeApproval,
      observedHandoff: fx.daveObservedCite,
      expectedApproverMemberId: 'carol',
      expectedDeliverablePath: 'materials/handoff-cite.md',
      expectedDeliverableSha256: VALID_CITE_SHA,
    })

    const builtReport = buildInstalledEndToEndReport(makeValidE2eReportInputs(primaryDelivery, citeDelivery))
    const verifiedReport = assertInstalledEndToEndReport(builtReport)
    expect(verifiedReport.handoffDelivered).toBe(true)
    expect(verifiedReport.deliveredHandoffId).toBe('hnd-primary-01')
    expect(verifiedReport.deliveredHandoffStatus).toBe('delivered')
    expect(verifiedReport.linkedHandoffPublicationId).toBe('pub-handoff-01')
    expect(verifiedReport.approvedHandoffPublicationId).toBe('pub-handoff-01')
    expect(verifiedReport.deliveredHandoffDigest).toBe(VALID_DIGEST_A)
    expect(verifiedReport.approvedHandoffBindingDigest).toBe(VALID_DIGEST_A)
    expect(verifiedReport.removedSourceHandoffDeliveredBeforeRemoval).toBe(true)
    expect(verifiedReport.removedSourceHandoffDenied).toBe('SOURCE_UNAVAILABLE')

    // Missing destination handoff read
    expect(() => assertDeliveredHandoffObservation({
      expectedHandoff: fx.primarySubmission,
      approvedPublication: fx.primaryApproval,
      observedHandoff: null,
      expectedApproverMemberId: 'carol',
      expectedDeliverablePath: 'materials/orchard.md',
      expectedDeliverableSha256: VALID_ORCHARD_SHA,
    })).toThrow(/delivered handoff/i)

    // Non-delivered status (`approved` instead of `delivered`)
    expect(() => assertDeliveredHandoffObservation({
      expectedHandoff: fx.primarySubmission,
      approvedPublication: fx.primaryApproval,
      observedHandoff: { ...fx.daveObservedPrimary, status: 'approved' },
      expectedApproverMemberId: 'carol',
      expectedDeliverablePath: 'materials/orchard.md',
      expectedDeliverableSha256: VALID_ORCHARD_SHA,
    })).toThrow(/delivered handoff/i)

    // Missing deliveredAt timestamp
    expect(() => assertDeliveredHandoffObservation({
      expectedHandoff: fx.primarySubmission,
      approvedPublication: fx.primaryApproval,
      observedHandoff: { ...fx.daveObservedPrimary, deliveredAt: null },
      expectedApproverMemberId: 'carol',
      expectedDeliverablePath: 'materials/orchard.md',
      expectedDeliverableSha256: VALID_ORCHARD_SHA,
    })).toThrow(/delivered handoff/i)

    // Mismatched linkedPublicationId vs approved publication
    expect(() => assertDeliveredHandoffObservation({
      expectedHandoff: fx.primarySubmission,
      approvedPublication: fx.primaryApproval,
      observedHandoff: { ...fx.daveObservedPrimary, linkedPublicationId: 'pub-wrong-99' },
      expectedApproverMemberId: 'carol',
      expectedDeliverablePath: 'materials/orchard.md',
      expectedDeliverableSha256: VALID_ORCHARD_SHA,
    })).toThrow(/delivered handoff/i)

    // Uncommitted single-inbox approval state (`pending_approval` instead of `sent`)
    expect(() => assertDeliveredHandoffObservation({
      expectedHandoff: fx.primarySubmission,
      approvedPublication: {
        record: { ...fx.primaryApproval.record, state: 'pending_approval' },
      },
      observedHandoff: fx.daveObservedPrimary,
      expectedApproverMemberId: 'carol',
      expectedDeliverablePath: 'materials/orchard.md',
      expectedDeliverableSha256: VALID_ORCHARD_SHA,
    })).toThrow(/single-inbox approval/i)

    // Wrong approver member ID
    expect(() => assertDeliveredHandoffObservation({
      expectedHandoff: fx.primarySubmission,
      approvedPublication: {
        record: {
          ...fx.primaryApproval.record,
          approval: { ...fx.primaryApproval.record.approval, approvedByMemberId: 'alice' },
        },
      },
      observedHandoff: fx.daveObservedPrimary,
      expectedApproverMemberId: 'carol',
      expectedDeliverablePath: 'materials/orchard.md',
      expectedDeliverableSha256: VALID_ORCHARD_SHA,
    })).toThrow(/single-inbox approval/i)

    // Mismatched export digest
    expect(() => assertDeliveredHandoffObservation({
      expectedHandoff: fx.primarySubmission,
      approvedPublication: fx.primaryApproval,
      observedHandoff: { ...fx.daveObservedPrimary, exportDigest: 'f'.repeat(64) },
      expectedApproverMemberId: 'carol',
      expectedDeliverablePath: 'materials/orchard.md',
      expectedDeliverableSha256: VALID_ORCHARD_SHA,
    })).toThrow(/delivered handoff/i)

    // Wrong deliverable digest
    expect(() => assertDeliveredHandoffObservation({
      expectedHandoff: fx.primarySubmission,
      approvedPublication: fx.primaryApproval,
      observedHandoff: {
        ...fx.daveObservedPrimary,
        selectedDeliverables: [{ relativePath: 'materials/orchard.md', sha256: 'e'.repeat(64) }],
      },
      expectedApproverMemberId: 'carol',
      expectedDeliverablePath: 'materials/orchard.md',
      expectedDeliverableSha256: VALID_ORCHARD_SHA,
    })).toThrow(/delivered handoff/i)

    // Report builder explicitly rejects missing/wrong delivery or missing post-removal SOURCE_UNAVAILABLE before returning
    expect(() => buildInstalledEndToEndReport(makeValidE2eReportInputs(
      { ...primaryDelivery, status: 'pending_review' },
      citeDelivery,
    ))).toThrow(/real delivered handoff/i)
    expect(() => buildInstalledEndToEndReport({
      ...makeValidE2eReportInputs(primaryDelivery, citeDelivery),
      removedSourceHandoffDenied: 'HANDOFF_NOT_FOUND',
    })).toThrow(/SOURCE_UNAVAILABLE/i)
  })

  it('executes the actual embedded post-restart verifier separating unrevoked recovery from revoked emp-alpha refusal, rollback non-revival, and concealment', () => {
    const postRestartSource = buildInstalledPostRestartScript({ adminClientTimeoutMs: 15_000 })
    const { buildInstalledPostRestartReport } = extractEmbeddedFunctions(
      postRestartSource,
      ['buildInstalledPostRestartReport'],
      'p1-post-restart-embedded-helpers.js',
    )

    const validInputs = makeValidPostRestartInputs()
    const built = buildInstalledPostRestartReport(validInputs)
    const verified = assertInstalledPostRestartReport(built)
    expect(verified.recoveredCrashProjectCode).toBe('proj-beta')
    expect(verified.recoveredCrashTargetId).toBe('emp-beta')
    expect(verified.revokedAssignmentReadStatus).toBe(403)
    expect(verified.revokedAssignmentReadCode).toBe('CAPABILITY_DISABLED')
    expect(verified.revokedAssignmentReplayStatus).toBe(403)
    expect(verified.revokedAssignmentReplayCode).toBe('CAPABILITY_DISABLED')
    expect(verified.rollbackAuthorityCheckSummary).toBe('INSTALLED_ROLLBACK_MUTATE_BLOCKED:LISTED=false:DENIED=true')

    // Reject unrevoked crash recovery conflated back onto proj-alpha / emp-alpha
    expect(() => buildInstalledPostRestartReport({
      ...validInputs,
      recoveredCrashProjectCode: 'proj-alpha',
      recoveredCrashTargetId: 'emp-alpha',
    })).toThrow(/Post-restart/i)

    // Reject revoked assignment read or replay succeeding instead of 403 CAPABILITY_DISABLED
    expect(() => buildInstalledPostRestartReport({
      ...validInputs,
      revokedAssignmentReadStatus: 200,
      revokedAssignmentReadCode: '',
    })).toThrow(/Post-restart/i)
    expect(() => buildInstalledPostRestartReport({
      ...validInputs,
      revokedAssignmentReplayStatus: 200,
      revokedAssignmentReplayCode: '',
    })).toThrow(/Post-restart/i)

    // Reject duplicate execution across restart
    expect(() => buildInstalledPostRestartReport({
      ...validInputs,
      totalCallsAfterRestart: 16,
    })).toThrow(/Post-restart/i)

    // Reject rollback of emp-alpha reviving project_plan_mutate authority
    expect(() => buildInstalledPostRestartReport({
      ...validInputs,
      rollbackAuthorityCheckSummary: 'INSTALLED_ROLLBACK_MUTATE_BLOCKED:LISTED=true:DENIED=false',
    })).toThrow(/Post-restart/i)
    expect(() => buildInstalledPostRestartReport({
      ...validInputs,
      rollbackAuthorityPlanUnchanged: false,
    })).toThrow(/Post-restart/i)

    // Reject concealment leaks across restart (private metadata, revoked summary, or Dave reading Carol's task)
    expect(() => buildInstalledPostRestartReport({
      ...validInputs,
      cardAlpha1PrivateMetadataConcealed: false,
    })).toThrow(/Post-restart/i)
    expect(() => buildInstalledPostRestartReport({
      ...validInputs,
      revokedAssignmentConcealedInList: false,
    })).toThrow(/Post-restart/i)
    expect(() => buildInstalledPostRestartReport({
      ...validInputs,
      recoveredCrashConcealedFromDaveStatus: 200,
      recoveredCrashConcealedFromDaveCode: '',
    })).toThrow(/Post-restart/i)
    expect(() => buildInstalledPostRestartReport({
      ...validInputs,
      recoveredCrashConcealedInDaveList: false,
    })).toThrow(/Post-restart/i)
  })

  it('fails closed in the outer harness validators on bad e2e or post-restart observations', () => {
    const scriptSource = buildInstalledEndToEndScript({ adminClientTimeoutMs: 15_000 })
    const { assertDeliveredHandoffObservation, buildInstalledEndToEndReport } = extractEmbeddedFunctions(
      scriptSource,
      ['assertDeliveredHandoffObservation', 'buildInstalledEndToEndReport'],
      'p1-e2e-outer-helpers.js',
    )
    const fx = makeValidHandoffFixtures()

    const primaryDelivery = assertDeliveredHandoffObservation({
      expectedHandoff: fx.primarySubmission,
      approvedPublication: fx.primaryApproval,
      observedHandoff: fx.daveObservedPrimary,
      expectedApproverMemberId: 'carol',
      expectedDeliverablePath: 'materials/orchard.md',
      expectedDeliverableSha256: VALID_ORCHARD_SHA,
    })
    const citeDelivery = assertDeliveredHandoffObservation({
      expectedHandoff: fx.citeSubmission,
      approvedPublication: fx.citeApproval,
      observedHandoff: fx.daveObservedCite,
      expectedApproverMemberId: 'carol',
      expectedDeliverablePath: 'materials/handoff-cite.md',
      expectedDeliverableSha256: VALID_CITE_SHA,
    })
    const validReport = buildInstalledEndToEndReport(makeValidE2eReportInputs(primaryDelivery, citeDelivery))

    expect(() => assertInstalledEndToEndReport({ ...validReport, handoffDelivered: false })).toThrow()
    expect(() => assertInstalledEndToEndReport({ ...validReport, deliveredHandoffStatus: 'approved' })).toThrow()
    expect(() => assertInstalledEndToEndReport({
      ...validReport,
      linkedHandoffPublicationId: 'pub-other',
    })).toThrow(/linked publication/i)
    expect(() => assertInstalledEndToEndReport({
      ...validReport,
      deliveredHandoffDigest: '0'.repeat(64),
    })).toThrow(/digest/i)
    expect(() => assertInstalledEndToEndReport({
      ...validReport,
      approvedHandoffPublicationState: 'pending_approval',
    })).toThrow()
    expect(() => assertInstalledEndToEndReport({
      ...validReport,
      removedSourceHandoffDeliveredBeforeRemoval: false,
    })).toThrow()
    expect(() => assertInstalledEndToEndReport({
      ...validReport,
      removedSourceHandoffDenied: 'HANDOFF_NOT_DELIVERED',
    })).toThrow()
    expect(() => assertInstalledEndToEndReport({
      ...validReport,
      removedSourceHandoffId: validReport.deliveredHandoffId,
    })).toThrow(/distinct/i)

    const { buildInstalledPostRestartReport } = extractEmbeddedFunctions(
      buildInstalledPostRestartScript({ adminClientTimeoutMs: 15_000 }),
      ['buildInstalledPostRestartReport'],
      'p1-post-restart-outer-helpers.js',
    )
    const validPostRestart = buildInstalledPostRestartReport(makeValidPostRestartInputs())
    expect(assertInstalledPostRestartReport(validPostRestart).revokedBobStatus).toBe(401)
    expect(() => assertInstalledPostRestartReport({ ...validPostRestart, revokedBobStatus: 200 })).toThrow()
    expect(() => assertInstalledPostRestartReport({ ...validPostRestart, mutateStillDisabled: false })).toThrow()
    expect(() => assertInstalledPostRestartReport({ ...validPostRestart, totalCallsAfterRestart: 16 })).toThrow(/extra model calls/i)
    expect(() => assertInstalledPostRestartReport({ ...validPostRestart, recoveredCrashRevisionId: 'rev-wrong' })).toThrow(/active beta target/i)
    expect(() => assertInstalledPostRestartReport({ ...validPostRestart, rollbackAuthorityCheckRevisionId: 'rev-wrong' })).toThrow(/rolled-back alpha target/i)
    expect(() => assertInstalledPostRestartReport({ ...validPostRestart, revokedAssignmentReadCode: 'OK' })).toThrow()
    expect(() => assertInstalledPostRestartReport({ ...validPostRestart, recoveredCrashConcealedFromDaveStatus: 200 })).toThrow()

    expect(resolveBoundedTimeoutMs('DSH_QUALIFY_DOCKER_TIMEOUT_MS', 300_000, {})).toBe(300_000)
    expect(resolveAdminClientTimeoutMs('/tmp/octopus-linux-arm64-0.2.1-alpha.1.tar.gz', 300_000, {}, 'arm64')).toBe(15_000)
  })

  it('enforces bounded slow-emulator assignment wait deadlines with elapsed/status diagnostics and caller cancellation across both embedded loops', async () => {
    const nativeArmTarball = '/tmp/octopus-linux-arm64-0.2.1-alpha.1.tar.gz'
    const emulatedX64Tarball = '/tmp/octopus-linux-x64-0.2.1-alpha.1.tar.gz'

    // Native limits stay strictly preserved (30s assignment wait, 15s admin client, 300s stage exec, 30s cleanup).
    expect(resolveAssignmentSettleTimeoutMs(nativeArmTarball, 300_000, {}, 'arm64')).toBe(DEFAULT_NATIVE_ASSIGNMENT_WAIT_TIMEOUT_MS)
    expect(resolveAssignmentSettleTimeoutMs(nativeArmTarball, 600_000, {}, 'arm64')).toBe(DEFAULT_NATIVE_ASSIGNMENT_WAIT_TIMEOUT_MS)
    expect(resolveAssignmentSettleTimeoutMs(emulatedX64Tarball, 300_000, {}, 'x64')).toBe(DEFAULT_NATIVE_ASSIGNMENT_WAIT_TIMEOUT_MS)
    expect(resolveAdminClientTimeoutMs(nativeArmTarball, 300_000, {}, 'arm64')).toBe(15_000)
    expect(resolveAdminClientTimeoutMs(emulatedX64Tarball, 300_000, {}, 'x64')).toBe(15_000)
    expect(resolveQualificationStageExecTimeoutMs(nativeArmTarball, 300_000, 600_000, 'arm64')).toBe(300_000)
    expect(resolveContainerCleanupTimeoutMs(nativeArmTarball, 15_000, 'arm64')).toBe(30_000)

    // Emulated x64 on arm64 receives bounded slow-emulator budgets.
    const x64AssignWaitMs = resolveAssignmentSettleTimeoutMs(emulatedX64Tarball, 300_000, {}, 'arm64')
    expect(x64AssignWaitMs).toBe(150_000)
    expect(resolveAssignmentSettleTimeoutMs(emulatedX64Tarball, 600_000, {}, 'arm64')).toBe(180_000)
    expect(resolveAdminClientTimeoutMs(emulatedX64Tarball, 300_000, {}, 'arm64')).toBe(45_000)
    expect(resolveAdminClientTimeoutMs(emulatedX64Tarball, 600_000, {}, 'arm64')).toBe(60_000)
    expect(resolveQualificationStageExecTimeoutMs(emulatedX64Tarball, 300_000, 600_000, 'arm64')).toBe(600_000)
    expect(resolveContainerCleanupTimeoutMs(emulatedX64Tarball, 45_000, 'arm64')).toBe(45_000)

    // Explicit env override validation for DSH_QUALIFY_ASSIGNMENT_WAIT_TIMEOUT_MS.
    expect(resolveAssignmentSettleTimeoutMs(nativeArmTarball, 300_000, {
      DSH_QUALIFY_ASSIGNMENT_WAIT_TIMEOUT_MS: '90000',
    }, 'arm64')).toBe(90_000)
    expect(() => resolveAssignmentSettleTimeoutMs(nativeArmTarball, 300_000, {
      DSH_QUALIFY_ASSIGNMENT_WAIT_TIMEOUT_MS: '5000',
    }, 'arm64')).toThrow(/10000.*300000/)
    expect(() => resolveAssignmentSettleTimeoutMs(nativeArmTarball, 300_000, {
      DSH_QUALIFY_ASSIGNMENT_WAIT_TIMEOUT_MS: '999999',
    }, 'arm64')).toThrow(/10000.*300000/)

    const scripts = [
      {
        label: 'buildInstalledEndToEndScript',
        source: buildInstalledEndToEndScript({ adminClientTimeoutMs: 45_000, assignmentWaitTimeoutMs: x64AssignWaitMs }),
      },
      {
        label: 'buildInstalledPostRestartScript',
        source: buildInstalledPostRestartScript({ adminClientTimeoutMs: 45_000, assignmentWaitTimeoutMs: x64AssignWaitMs }),
      },
    ] as const

    for (const entry of scripts) {
      const awaitAssignmentSettled = extractEmbeddedAwaitAssignmentSettled(
        entry.source,
        `${entry.label}-wait.js`,
      )

      // 1. Permanently-running assignment MUST fail after the bounded deadline with rich elapsed/status diagnostics (never false pass).
      let stuckClockMs = 1_000
      let stuckErr = ''
      try {
        await awaitAssignmentSettled(
          'tok-bob',
          'proj-alpha',
          {
            assignmentId: 'assign-inst-1',
            status: 'running',
            errorCode: null,
            completedAt: null,
            executedTools: ['project_plan_query'],
          },
          {
            timeoutMs: 30_000,
            pollIntervalMs: 1_000,
            now: () => stuckClockMs,
            sleep: async (ms) => { stuckClockMs += ms },
            pollAssignment: async () => {
              stuckClockMs += 500
              return {
                assignmentId: 'assign-inst-1',
                status: 'running',
                errorCode: null,
                completedAt: null,
                executedTools: ['project_plan_query'],
              }
            },
          },
        )
      } catch (error: unknown) {
        stuckErr = error instanceof Error ? error.message : String(error)
      }
      expect(stuckErr).toContain("Assignment 'assign-inst-1' in project 'proj-alpha' did not settle within 30000ms")
      expect(stuckErr).toContain('elapsedMs=30000')
      expect(stuckErr).toContain('attempts=20')
      expect(stuckErr).toContain('status=running')
      expect(stuckErr).toContain('errorCode=null')
      expect(stuckErr).toContain('completedAt=null')
      expect(stuckErr).toContain('project_plan_query')

      // 2. Later completion before the slow-emulator deadline (e.g. 72s > native 30s, < 150s x64 deadline) succeeds with full result/tools.
      let slowClockMs = 0
      const expectedTools = [
        'project_plan_query',
        'project_asset_pull',
        'project_kb_retrieve',
        'project_kb_read',
        'project_asset_push',
        'project_plan_mutate',
      ]
      const settledLate = await awaitAssignmentSettled(
        'tok-bob',
        'proj-alpha',
        {
          assignmentId: 'assign-inst-1',
          status: 'running',
          errorCode: null,
          completedAt: null,
          executedTools: [],
        },
        {
          pollIntervalMs: 10_000,
          now: () => slowClockMs,
          sleep: async (ms) => { slowClockMs += ms },
          pollAssignment: async () => {
            slowClockMs += 2_000
            if (slowClockMs >= 72_000) {
              return {
                assignmentId: 'assign-inst-1',
                status: 'completed',
                resultSummary: 'INSTALLED_EMP_OK:zinnia314:5719:UNPINNED_DENIED:PLAN_UPDATED',
                sessionId: 'sess-x64-1',
                completedAt: '2026-12-20T21:49:42.000Z',
                errorCode: null,
                executedTools: expectedTools,
              }
            }
            return {
              assignmentId: 'assign-inst-1',
              status: 'running',
              errorCode: null,
              completedAt: null,
              executedTools: ['project_plan_query'],
            }
          },
        },
      )
      expect(settledLate.status).toBe('completed')
      expect(settledLate.resultSummary).toBe('INSTALLED_EMP_OK:zinnia314:5719:UNPINNED_DENIED:PLAN_UPDATED')
      expect(settledLate.executedTools).toEqual(expectedTools)
      expect(slowClockMs).toBeGreaterThanOrEqual(72_000)
      expect(slowClockMs).toBeLessThan(x64AssignWaitMs)

      // 3. Already-settled initial assignment returns immediately without polling.
      let pollCalls = 0
      const immediate = await awaitAssignmentSettled(
        'tok-bob',
        'proj-alpha',
        { assignmentId: 'assign-done', status: 'completed', resultSummary: 'OK', executedTools: [] },
        {
          pollAssignment: async () => {
            pollCalls += 1
            return { assignmentId: 'assign-done', status: 'completed' }
          },
        },
      )
      expect(immediate.status).toBe('completed')
      expect(pollCalls).toBe(0)

      // 4. Caller cancellation: pre-aborted signal aborts immediately with 0 polls.
      const preAborted = new AbortController()
      preAborted.abort(new Error('caller cancelled before poll'))
      let preAbortPolls = 0
      await expect(awaitAssignmentSettled(
        'tok-bob',
        'proj-alpha',
        { assignmentId: 'assign-cancel-1', status: 'running', errorCode: null, completedAt: null, executedTools: [] },
        {
          signal: preAborted.signal,
          pollAssignment: async () => {
            preAbortPolls += 1
            return { assignmentId: 'assign-cancel-1', status: 'running' }
          },
        },
      )).rejects.toThrow('caller cancelled before poll')
      expect(preAbortPolls).toBe(0)

      // 5. Caller cancellation: aborting during real sleep wakes immediately without waiting for timeout.
      const sleepAbort = new AbortController()
      const sleepPromise = awaitAssignmentSettled(
        'tok-bob',
        'proj-alpha',
        { assignmentId: 'assign-cancel-2', status: 'running', errorCode: null, completedAt: null, executedTools: [] },
        {
          timeoutMs: 60_000,
          pollIntervalMs: 30_000,
          signal: sleepAbort.signal,
          pollAssignment: async () => ({ assignmentId: 'assign-cancel-2', status: 'running' }),
        },
      )
      setTimeout(() => { sleepAbort.abort() }, 15)
      await expect(sleepPromise).rejects.toMatchObject({ name: 'AbortError' })

      // 6. Caller cancellation: aborting while pollAssignment is pending rejects immediately.
      const inflightAbort = new AbortController()
      const inflightPromise = awaitAssignmentSettled(
        'tok-bob',
        'proj-alpha',
        { assignmentId: 'assign-cancel-3', status: 'running', errorCode: null, completedAt: null, executedTools: [] },
        {
          timeoutMs: 60_000,
          pollIntervalMs: 1,
          sleep: async () => undefined,
          signal: inflightAbort.signal,
          pollAssignment: async () => new Promise<Record<string, unknown>>(() => {
            // Intentionally never settles unless caller cancels.
          }),
        },
      )
      setTimeout(() => { inflightAbort.abort() }, 15)
      await expect(inflightPromise).rejects.toMatchObject({ name: 'AbortError' })
    }
  })
})
