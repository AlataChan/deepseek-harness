/**
 * Deterministic Step 2 (`citation_check`) verification and checklist rendering.
 *
 * Every citation claimed in Step 1 (`requirement_analysis`) is resolved via canonical `realpath`
 * inside the pinned read-only snapshot, verified against Step 0's SHA-256 inventory and live file
 * bytes, and matched verbatim (modulo whitespace normalization) against the file contents.
 *
 * @module @deepseek-ai/dsh-experimental-agent-flow/citations
 */
import { readFile } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import {
  confineFlowPath,
  sha256Hex,
  verifyPinnedSnapshot,
  type PinnedFlowPaths,
} from './paths.ts'
import {
  QINGHE_CHECKLIST_WORKFLOW_ID,
  QINGHE_CHECKLIST_WORKFLOW_VERSION,
  FlowPathDeniedError,
  type CitationCheckResult,
  type RejectedCitation,
  type RequirementAnalysisResult,
  type SnapshotInventoryResult,
  type VerifiedCitation,
} from './types.ts'

function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/gu, ' ').trim()
}

/**
 * Deterministically verify every citation in `analysis` against the canonical read-only pinned snapshot
 * and render the final checklist Markdown with explicit verification status.
 * @param paths - Pinned snapshot and private output directory paths.
 * @param inventory - Verified Step 0 (`snapshot_inventory`) output.
 * @param analysis - Structured Step 1 (`requirement_analysis`) output.
 * @returns Deterministic `CitationCheckResult` with verified/rejected citations and rendered Markdown.
 */
export async function verifyCitations(
  paths: PinnedFlowPaths,
  inventory: SnapshotInventoryResult,
  analysis: RequirementAnalysisResult,
): Promise<CitationCheckResult> {
  const verifiedRoots = await verifyPinnedSnapshot(paths)
  const inventoryByPath = new Map(inventory.files.map(entry => [entry.relativePath, entry]))
  const fileCache = new Map<string, { readonly sha256: string; readonly normalized: string; readonly raw: string }>()

  const verifiedCitations: VerifiedCitation[] = []
  const rejectedCitations: RejectedCitation[] = []

  for (const item of analysis.items) {
    for (const citation of item.citations) {
      const rawPath = citation.path.trim()
      if (rawPath === '' || isAbsolute(rawPath)) {
        rejectedCitations.push({
          itemId: item.id,
          path: citation.path,
          quote: citation.quote,
          reason: 'Citation path must be a non-empty path relative to the pinned snapshot',
        })
        continue
      }
      let canonicalTarget: string
      try {
        canonicalTarget = await confineFlowPath(
          { snapshotPath: verifiedRoots.snapshotPath, runOutDir: verifiedRoots.runOutDir, cwd: verifiedRoots.snapshotPath },
          resolve(verifiedRoots.snapshotPath, rawPath),
          'read',
        )
      } catch (error) {
        rejectedCitations.push({
          itemId: item.id,
          path: citation.path,
          quote: citation.quote,
          reason: error instanceof FlowPathDeniedError
            ? error.message
            : `Citation path rejected: ${error instanceof Error ? error.message : String(error)}`,
        })
        continue
      }

      const relPath = relative(verifiedRoots.snapshotPath, canonicalTarget).split(sep).join('/')
      if (relPath.startsWith('..') || isAbsolute(relPath)) {
        rejectedCitations.push({
          itemId: item.id,
          path: citation.path,
          quote: citation.quote,
          reason: 'Citation path resolves outside the pinned snapshot',
        })
        continue
      }

      const inventoryEntry = inventoryByPath.get(relPath)
      if (!inventoryEntry) {
        rejectedCitations.push({
          itemId: item.id,
          path: citation.path,
          quote: citation.quote,
          reason: `Cited file '${relPath}' is not present in pinned snapshot ${inventory.snapshotVersion}`,
        })
        continue
      }

      let cached = fileCache.get(relPath)
      if (!cached) {
        const bytes = await readFile(canonicalTarget)
        const raw = bytes.toString('utf8')
        cached = { sha256: sha256Hex(bytes), raw, normalized: normalizeWhitespace(raw) }
        fileCache.set(relPath, cached)
      }

      if (cached.sha256 !== inventoryEntry.sha256) {
        rejectedCitations.push({
          itemId: item.id,
          path: citation.path,
          quote: citation.quote,
          reason: `Snapshot drift detected for '${relPath}': live SHA-256 does not match Step 0 inventory`,
        })
        continue
      }

      if (citation.sha256 !== undefined && citation.sha256 !== cached.sha256) {
        rejectedCitations.push({
          itemId: item.id,
          path: citation.path,
          quote: citation.quote,
          reason: `Claimed SHA-256 for '${relPath}' does not match pinned snapshot file`,
        })
        continue
      }

      const normalizedQuote = normalizeWhitespace(citation.quote)
      if (normalizedQuote.length === 0 || (!cached.raw.includes(citation.quote) && !cached.normalized.includes(normalizedQuote))) {
        rejectedCitations.push({
          itemId: item.id,
          path: citation.path,
          quote: citation.quote,
          reason: `Cited excerpt was not found verbatim in '${relPath}'`,
        })
        continue
      }

      verifiedCitations.push({
        itemId: item.id,
        relativePath: relPath,
        quote: citation.quote,
        sha256: cached.sha256,
      })
    }
  }

  const totalCitations = verifiedCitations.length + rejectedCitations.length
  const verified = rejectedCitations.length === 0 && verifiedCitations.length > 0
  const renderedMarkdown = renderChecklistMarkdown(inventory, analysis, verifiedCitations, rejectedCitations, verified)

  return {
    verified,
    totalCitations,
    verifiedCitations,
    rejectedCitations,
    renderedMarkdown,
  }
}

function renderChecklistMarkdown(
  inventory: SnapshotInventoryResult,
  analysis: RequirementAnalysisResult,
  verifiedCitations: readonly VerifiedCitation[],
  rejectedCitations: readonly RejectedCitation[],
  verified: boolean,
): string {
  const lines: string[] = [
    `# 清禾申报材料核对清单 (${inventory.projectCode})`,
    '',
    `- Flow: \`${QINGHE_CHECKLIST_WORKFLOW_ID}@${QINGHE_CHECKLIST_WORKFLOW_VERSION}\``,
    `- Pinned Snapshot: \`${inventory.snapshotVersion}\` (${inventory.fileCount} files, guidelines: \`${inventory.guidelinesFile}\`)`,
    `- Citation Verification: ${verified ? 'VERIFIED' : 'FAILED'} (${verifiedCitations.length} verified, ${rejectedCitations.length} rejected)`,
    '',
    '## 摘要',
    analysis.summary,
    '',
    '## 核对条目',
  ]

  for (const item of analysis.items) {
    lines.push(`- [${item.status}] **${item.id}** ${item.requirement}`)
    if (item.notes.trim() !== '') lines.push(`  - 说明: ${item.notes}`)
    const itemVerified = verifiedCitations.filter(c => c.itemId === item.id)
    for (const c of itemVerified) {
      lines.push(`  - 引用已校验: \`${c.relativePath}\` (sha256:${c.sha256.slice(0, 12)}) — "${c.quote}"`)
    }
    const itemRejected = rejectedCitations.filter(c => c.itemId === item.id)
    for (const c of itemRejected) {
      lines.push(`  - 引用未通过: \`${c.path}\` — ${c.reason}`)
    }
  }

  if (analysis.missingMaterials.length > 0) {
    lines.push('', '## 待补充材料')
    for (const missing of analysis.missingMaterials) {
      lines.push(`- ${missing}`)
    }
  }

  if (rejectedCitations.length > 0) {
    lines.push('', '## 引用校验未通过明细')
    for (const rejected of rejectedCitations) {
      lines.push(`- [${rejected.itemId}] \`${rejected.path}\`: ${rejected.reason}`)
    }
  }

  return `${lines.join('\n')}\n`
}
