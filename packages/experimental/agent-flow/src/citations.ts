/**
 * Deterministic Step 2 (`citation_check`) verification and checklist rendering.
 *
 * Every checklist item and every citation claimed in Step 1 (`requirement_analysis`) is verified
 * individually by positional index against canonical `realpath` paths inside the pinned read-only
 * snapshot, Step 0's SHA-256 inventory, live file bytes, and verbatim excerpt presence (modulo
 * whitespace normalization). Duplicate item IDs fail closed so citations and grounding statuses
 * can never bleed across items. Missing-material claims must be grounded verbatim in verified
 * excerpts of excerpt-grounded `missing` or `needs_clarification` items.
 *
 * Verification establishes verbatim excerpt existence and SHA-256 pin integrity only; it does not
 * assert factual entailment of model-authored conclusions or item statuses.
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
  CITATION_VERIFICATION_SCOPE,
  QINGHE_CHECKLIST_WORKFLOW_ID,
  QINGHE_CHECKLIST_WORKFLOW_VERSION,
  FlowPathDeniedError,
  type CitationCheckResult,
  type ItemGrounding,
  type RejectedCitation,
  type RequirementAnalysisResult,
  type SnapshotInventoryResult,
  type UnsupportedMissingMaterial,
  type VerifiedCitation,
} from './types.ts'

/** Optional runtime-owned presentation metadata for checklist rendering. */
export interface VerifyCitationsOptions {
  /** Human-readable project display title overriding or supplementing manifest metadata. */
  readonly projectTitle?: string | undefined
}

function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/gu, ' ').trim()
}

function normalizeForMatch(text: string): string {
  return normalizeWhitespace(text).toLowerCase()
}

/**
 * Deterministically verify every item, citation, and missing-material claim in `analysis` against
 * the canonical read-only pinned snapshot and render the final checklist Markdown with explicit
 * per-item grounding and excerpt-existence scope.
 * @param paths - Pinned snapshot and private output directory paths.
 * @param inventory - Verified Step 0 (`snapshot_inventory`) output.
 * @param analysis - Structured Step 1 (`requirement_analysis`) output.
 * @param options - Optional runtime-owned project display metadata.
 * @returns Deterministic `CitationCheckResult` with per-item grounding, verified/rejected citations, and rendered Markdown.
 */
export async function verifyCitations(
  paths: PinnedFlowPaths,
  inventory: SnapshotInventoryResult,
  analysis: RequirementAnalysisResult,
  options?: VerifyCitationsOptions,
): Promise<CitationCheckResult> {
  const verifiedRoots = await verifyPinnedSnapshot(paths)
  const inventoryByPath = new Map(inventory.files.map(entry => [entry.relativePath, entry]))
  const fileCache = new Map<string, { readonly sha256: string; readonly normalized: string; readonly raw: string }>()

  const idCounts = new Map<string, number>()
  for (const item of analysis.items) {
    idCounts.set(item.id, (idCounts.get(item.id) ?? 0) + 1)
  }

  const verifiedCitations: VerifiedCitation[] = []
  const rejectedCitations: RejectedCitation[] = []
  const itemGroundings: ItemGrounding[] = []
  const itemVerifiedByIndex: VerifiedCitation[][] = []
  const itemRejectedByIndex: RejectedCitation[][] = []
  const groundedGapQuotes: string[] = []

  for (const [itemIndex, item] of analysis.items.entries()) {
    const isDuplicateId = (idCounts.get(item.id) ?? 0) > 1
    const itemVerified: VerifiedCitation[] = []
    const itemRejected: RejectedCitation[] = []
    itemVerifiedByIndex.push(itemVerified)
    itemRejectedByIndex.push(itemRejected)

    if (item.citations.length === 0) {
      itemGroundings.push({
        itemId: item.id,
        itemIndex,
        status: 'ungrounded',
        verifiedCitationCount: 0,
        rejectedCitationCount: 0,
        reason: isDuplicateId
          ? `Item has no citations grounding it in the pinned snapshot; duplicate item id '${item.id}' is ambiguous`
          : 'Item has no citations grounding it in the pinned snapshot',
      })
      continue
    }

    const itemVerifiedQuotes: string[] = []

    const pushRejected = (path: string, quote: string, reason: string): void => {
      const record: RejectedCitation = { itemId: item.id, itemIndex, path, quote, reason }
      itemRejected.push(record)
      rejectedCitations.push(record)
    }

    for (const citation of item.citations) {
      const rawPath = citation.path.trim()
      if (rawPath === '' || isAbsolute(rawPath)) {
        pushRejected(citation.path, citation.quote, 'Citation path must be a non-empty path relative to the pinned snapshot')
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
        pushRejected(
          citation.path,
          citation.quote,
          error instanceof FlowPathDeniedError
            ? error.message
            : `Citation path rejected: ${error instanceof Error ? error.message : String(error)}`,
        )
        continue
      }

      const relPath = relative(verifiedRoots.snapshotPath, canonicalTarget).split(sep).join('/')
      if (relPath.startsWith('..') || isAbsolute(relPath)) {
        pushRejected(citation.path, citation.quote, 'Citation path resolves outside the pinned snapshot')
        continue
      }

      const inventoryEntry = inventoryByPath.get(relPath)
      if (!inventoryEntry) {
        pushRejected(
          citation.path,
          citation.quote,
          `Cited file '${relPath}' is not present in pinned snapshot ${inventory.snapshotVersion}`,
        )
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
        pushRejected(
          citation.path,
          citation.quote,
          `Snapshot drift detected for '${relPath}': live SHA-256 does not match Step 0 inventory`,
        )
        continue
      }

      if (citation.sha256 !== undefined && citation.sha256 !== cached.sha256) {
        pushRejected(
          citation.path,
          citation.quote,
          `Claimed SHA-256 for '${relPath}' does not match pinned snapshot file`,
        )
        continue
      }

      const normalizedQuote = normalizeWhitespace(citation.quote)
      if (normalizedQuote.length === 0 || (!cached.raw.includes(citation.quote) && !cached.normalized.includes(normalizedQuote))) {
        pushRejected(citation.path, citation.quote, `Cited excerpt was not found verbatim in '${relPath}'`)
        continue
      }

      itemVerifiedQuotes.push(normalizeForMatch(citation.quote))
      const verifiedRecord: VerifiedCitation = {
        itemId: item.id,
        itemIndex,
        relativePath: relPath,
        quote: citation.quote,
        sha256: cached.sha256,
      }
      itemVerified.push(verifiedRecord)
      verifiedCitations.push(verifiedRecord)
    }

    if (itemRejected.length > 0) {
      const baseReason = `${itemRejected.length} citation(s) failed deterministic excerpt or digest verification`
      itemGroundings.push({
        itemId: item.id,
        itemIndex,
        status: 'citation_rejected',
        verifiedCitationCount: itemVerified.length,
        rejectedCitationCount: itemRejected.length,
        reason: isDuplicateId ? `${baseReason}; duplicate item id '${item.id}' is ambiguous` : baseReason,
      })
    } else if (isDuplicateId) {
      itemGroundings.push({
        itemId: item.id,
        itemIndex,
        status: 'duplicate_id',
        verifiedCitationCount: itemVerified.length,
        rejectedCitationCount: 0,
        reason: `Duplicate checklist item id '${item.id}' is ambiguous; each checklist item must have a unique id`,
      })
    } else if (itemVerified.length > 0) {
      itemGroundings.push({
        itemId: item.id,
        itemIndex,
        status: 'excerpt_verified',
        verifiedCitationCount: itemVerified.length,
        rejectedCitationCount: 0,
      })
      if (item.status === 'missing' || item.status === 'needs_clarification') {
        groundedGapQuotes.push(...itemVerifiedQuotes)
      }
    } else {
      itemGroundings.push({
        itemId: item.id,
        itemIndex,
        status: 'ungrounded',
        verifiedCitationCount: 0,
        rejectedCitationCount: 0,
        reason: 'Item produced no verified citations',
      })
    }
  }

  const unsupportedMissingMaterials: UnsupportedMissingMaterial[] = []
  for (const material of analysis.missingMaterials) {
    const normalizedMaterial = normalizeForMatch(material)
    if (normalizedMaterial.length === 0) {
      unsupportedMissingMaterials.push({
        material,
        reason: 'Missing-material claim is blank',
      })
      continue
    }
    if (groundedGapQuotes.length === 0) {
      unsupportedMissingMaterials.push({
        material,
        reason: 'Missing-material claim has no excerpt-grounded missing or needs_clarification checklist item',
      })
      continue
    }
    if (!groundedGapQuotes.some(quote => quote.includes(normalizedMaterial))) {
      unsupportedMissingMaterials.push({
        material,
        reason: 'Missing-material claim is not grounded verbatim in any verified excerpt of a missing or needs_clarification item',
      })
    }
  }

  const totalCitations = verifiedCitations.length + rejectedCitations.length
  const allItemsGrounded = itemGroundings.length > 0
    && itemGroundings.every(grounding => grounding.status === 'excerpt_verified')
  const verified = allItemsGrounded
    && rejectedCitations.length === 0
    && verifiedCitations.length > 0
    && unsupportedMissingMaterials.length === 0

  const projectTitle = options?.projectTitle?.trim()
    || inventory.projectTitle?.trim()
    || verifiedRoots.projectTitle?.trim()
    || undefined

  const renderedMarkdown = renderChecklistMarkdown({
    inventory,
    analysis,
    verifiedCitations,
    rejectedCitations,
    itemGroundings,
    itemVerifiedByIndex,
    itemRejectedByIndex,
    unsupportedMissingMaterials,
    verified,
    projectTitle,
  })

  return {
    verified,
    verificationScope: CITATION_VERIFICATION_SCOPE,
    totalCitations,
    verifiedCitations,
    rejectedCitations,
    itemGroundings,
    unsupportedMissingMaterials,
    renderedMarkdown,
  }
}

function renderChecklistMarkdown(input: {
  readonly inventory: SnapshotInventoryResult
  readonly analysis: RequirementAnalysisResult
  readonly verifiedCitations: readonly VerifiedCitation[]
  readonly rejectedCitations: readonly RejectedCitation[]
  readonly itemGroundings: readonly ItemGrounding[]
  readonly itemVerifiedByIndex: readonly (readonly VerifiedCitation[])[]
  readonly itemRejectedByIndex: readonly (readonly RejectedCitation[])[]
  readonly unsupportedMissingMaterials: readonly UnsupportedMissingMaterial[]
  readonly verified: boolean
  readonly projectTitle?: string | undefined
}): string {
  const {
    inventory,
    analysis,
    verifiedCitations,
    rejectedCitations,
    itemGroundings,
    itemVerifiedByIndex,
    itemRejectedByIndex,
    unsupportedMissingMaterials,
    verified,
    projectTitle,
  } = input
  const heading = projectTitle !== undefined && projectTitle.length > 0 && projectTitle !== inventory.projectCode
    ? `# ${projectTitle} 申报材料核对清单 (${inventory.projectCode})`
    : `# 申报材料核对清单 (${inventory.projectCode})`

  const groundedCount = itemGroundings.filter(g => g.status === 'excerpt_verified').length
  const ungroundedCount = itemGroundings.filter(g => g.status === 'ungrounded').length
  const rejectedItemCount = itemGroundings.filter(g => g.status === 'citation_rejected').length
  const duplicateIdCount = itemGroundings.filter(g => g.status === 'duplicate_id').length
  const unsupportedByMaterial = new Map(unsupportedMissingMaterials.map(u => [u.material, u]))

  const groundingSummaryParts = [
    `${groundedCount}/${itemGroundings.length} excerpt-grounded`,
    `${ungroundedCount} ungrounded`,
    `${rejectedItemCount} citation-rejected`,
    ...(duplicateIdCount > 0 ? [`${duplicateIdCount} duplicate-id`] : []),
  ]

  const lines: string[] = [
    heading,
    '',
    `- Flow: \`${QINGHE_CHECKLIST_WORKFLOW_ID}@${QINGHE_CHECKLIST_WORKFLOW_VERSION}\``,
    `- Pinned Snapshot: \`${inventory.snapshotVersion}\` (${inventory.fileCount} files, guidelines: \`${inventory.guidelinesFile}\`)`,
    `- Citation Verification: ${verified ? 'VERIFIED' : 'FAILED'} (${verifiedCitations.length} verified, ${rejectedCitations.length} rejected)`,
    `- Item Grounding: ${groundingSummaryParts.join(', ')}`,
    `- Verification Scope: \`${CITATION_VERIFICATION_SCOPE}\` (checks file membership, SHA-256 integrity, and verbatim excerpt existence only; does NOT verify factual entailment of item statuses or conclusions)`,
    '',
    '## 摘要',
    analysis.summary,
    '',
    '## 核对条目',
  ]

  for (const [itemIndex, item] of analysis.items.entries()) {
    const grounding = itemGroundings[itemIndex]
    const groundingLabel = grounding ? grounding.status : 'ungrounded'
    lines.push(`- [${item.status} | grounding: ${groundingLabel}] **${item.id}** ${item.requirement}`)
    if (item.notes.trim() !== '') lines.push(`  - 说明: ${item.notes}`)
    const itemVerified = itemVerifiedByIndex[itemIndex] ?? []
    for (const c of itemVerified) {
      lines.push(`  - 摘录存在已核验: \`${c.relativePath}\` (sha256:${c.sha256.slice(0, 12)}) — "${c.quote}"`)
    }
    if (grounding?.status === 'ungrounded' && grounding.reason) {
      lines.push(`  - 未提供引用: ${grounding.reason}`)
    }
    if (grounding?.status === 'duplicate_id' && grounding.reason) {
      lines.push(`  - 条目编号冲突: ${grounding.reason}`)
    }
    const itemRejected = itemRejectedByIndex[itemIndex] ?? []
    for (const c of itemRejected) {
      lines.push(`  - 摘录核验未通过: \`${c.path}\` — ${c.reason}`)
    }
  }

  if (analysis.missingMaterials.length > 0) {
    lines.push('', '## 待补充材料')
    for (const missing of analysis.missingMaterials) {
      const unsupported = unsupportedByMaterial.get(missing)
      if (unsupported) {
        lines.push(`- [UNSUPPORTED] ${missing} — ${unsupported.reason}`)
      } else {
        lines.push(`- ${missing}`)
      }
    }
  }

  if (unsupportedMissingMaterials.length > 0) {
    lines.push('', '## 未获引用支持的待补充材料声明')
    for (const unsupported of unsupportedMissingMaterials) {
      lines.push(`- \`${unsupported.material}\`: ${unsupported.reason}`)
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
