// @vitest-environment jsdom
/**
 * Mounted React and helper regression tests for Desktop Cloud Project Asset Vault
 * multiline Markdown preservation, single-file selection & byte-preserving push,
 * client SHA-256 digest & size verification, disclosure & local edited file consent,
 * validation, cancellation, errors, project/identity switch clearing, and stale async completions.
 */

import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Context } from '@deepseek-ai/cordis'
import type { WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import { LocaleRuntime, type TranslateNS } from '@deepseek-ai/dsh-client-locale/client'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import type {
  CloudDownloadedContinuationView,
  CloudProjectAssetItemView,
  CloudProjectAssetUploadInput,
  CloudProjectAssetUploadResult,
  CloudProjectDisclosureApprovalView,
  CloudProjectOverview,
} from '@deepseek-ai/dsh-experimental-project-workspace/client'
import {
  CloudProjectPanel,
  en,
  NS,
  ProjectWorkbenchRpcError,
  zh,
  type CloudProjectWorkbenchOps,
  type ProjectWorkbenchOps,
} from '../src/client/index.ts'
import {
  computeSha256Hex,
  computeSha256HexFallback,
  encodeBytesBase64,
  encodeUtf8Bytes,
  MAX_VAULT_UPLOAD_BYTES,
  validateVaultByteLength,
  validateVaultRelativePath,
} from '../src/client/vault-upload.ts'

afterEach(() => {
  cleanup()
})

const WEBKIT_REPRO_MARKDOWN = '# Overview\n\nFirst paragraph · 日志 🌊\n- 计划\n- Review\n'
const WEBKIT_REPRO_SHA256 = '508cbdd21e68142ef228aaa17367c4429853566dbc37aa418f42d0b3f12e2cbc'
const CORRUPTED_SINGLE_LINE_SHA256 = '710f539a75660fe0d7a25c7516f752bddbb44cfadd276140560154d3bdede13b'

function sha256Node(bytes: Uint8Array | Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function makeWorkspaceView(id: string, title: string, path: string): WorkspaceView {
  return {
    workspaceId: brandString<WorkspaceId>(id),
    path,
    title,
    sessionIds: [],
    createdAt: '2026-12-20T00:00:00.000Z',
    updatedAt: '2026-12-20T00:00:00.000Z',
  }
}

function makeAssetRecord(
  projectCode: string,
  relativePath: string,
  bytes: Uint8Array,
  contentType: string,
  versionNumber = 1,
): CloudProjectAssetItemView {
  const digest = sha256Node(bytes)
  return {
    projectCode,
    relativePath,
    currentDigest: digest,
    currentVersion: versionNumber,
    byteLength: bytes.byteLength,
    contentType,
    status: 'active',
    versions: [{
      versionNumber,
      digest,
      byteLength: bytes.byteLength,
      contentType,
      committedByMemberId: 'alice',
      committedAt: '2026-12-20T10:00:00.000Z',
      kbIndexed: true,
    }],
    kbRawRelPath: `raw/${relativePath.replaceAll('/', '__')}`,
    updatedAt: '2026-12-20T10:00:00.000Z',
  }
}

function makeCloudOverview(options: {
  readonly projectCode: string
  readonly tenantId?: string
  readonly organizationName?: string
  readonly assets?: readonly CloudProjectAssetItemView[]
  readonly disclosureApprovals?: readonly CloudProjectDisclosureApprovalView[]
}): CloudProjectOverview {
  const tenantId = options.tenantId ?? 'tenant-ngo'
  const organizationName = options.organizationName ?? 'Coastal Conservation Org'
  const assets = options.assets ?? [
    makeAssetRecord(options.projectCode, 'docs/existing.md', encodeUtf8Bytes('# Existing\n'), 'text/markdown'),
  ]
  return {
    summary: {
      tenantId,
      organizationName,
      projectCode: options.projectCode,
      isDesignatedManager: false,
      planRevision: 1,
      planItemCount: 0,
      assetCount: assets.length,
      pendingHandoffCount: 0,
      standingTeamsQualified: false,
      supportedStandingTeams: [],
      authorizedMembers: [
        { memberId: 'alice', displayName: 'Alice Author', isDesignatedManager: false },
        { memberId: 'bob', displayName: 'Bob Reviewer', isDesignatedManager: false },
      ],
      targets: [],
    },
    plan: {
      projectCode: options.projectCode,
      revision: 1,
      items: [],
      updatedAt: '2026-12-20T10:00:00.000Z',
    },
    activity: [],
    assets,
    assignments: [],
    handoffs: [],
    ...(options.disclosureApprovals !== undefined ? { disclosureApprovals: options.disclosureApprovals } : {}),
  }
}

function createTranslator(lang: 'en' | 'zh'): TranslateNS<'desktop-project-workspace'> {
  const ctx = new Context()
  const runtime = new LocaleRuntime(ctx)
  runtime.register(NS, { en, zh })
  runtime.setLocale(lang)
  return runtime.bind(NS)
}

function createStubLocalOps(): ProjectWorkbenchOps {
  return {
    getOverview: vi.fn(async () => { throw new Error('unused local getOverview') }),
    updateBundle: vi.fn(async () => { throw new Error('unused updateBundle') }),
    confirmCredentialBinding: vi.fn(async () => { throw new Error('unused confirmCredentialBinding') }),
    exportSnapshot: vi.fn(async () => { throw new Error('unused exportSnapshot') }),
    createPlanCard: vi.fn(async () => { throw new Error('unused createPlanCard') }),
    updatePlanCard: vi.fn(async () => { throw new Error('unused updatePlanCard') }),
    movePlanCard: vi.fn(async () => { throw new Error('unused movePlanCard') }),
    deletePlanCard: vi.fn(async () => { throw new Error('unused deletePlanCard') }),
    exportPlanMarkdown: vi.fn(async () => { throw new Error('unused exportPlanMarkdown') }),
    submitComposer: vi.fn(async () => { throw new Error('unused submitComposer') }),
    grantScopedPermission: vi.fn(async () => { throw new Error('unused grantScopedPermission') }),
    revokeScopedPermission: vi.fn(async () => { throw new Error('unused revokeScopedPermission') }),
  }
}

function createCloudOps(
  overviews: Record<string, CloudProjectOverview>,
  overrides: Partial<CloudProjectWorkbenchOps> = {},
): CloudProjectWorkbenchOps {
  return {
    listJoinedProjects: vi.fn(async () => ({
      enrolled: true,
      organizationName: 'Coastal Conservation Org',
      memberId: 'alice',
      projects: Object.values(overviews).map(o => o.summary),
    })),
    getOverview: vi.fn(async (code: string) => {
      const hit = overviews[code]
      if (hit === undefined) throw new Error(`Unknown project ${code}`)
      return hit
    }),
    mutatePlan: vi.fn(async () => { throw new Error('unused mutatePlan') }),
    uploadAsset: vi.fn(async (input: CloudProjectAssetUploadInput): Promise<CloudProjectAssetUploadResult> => {
      const decoded = Buffer.from(input.contentBase64, 'base64')
      const current = overviews[input.projectCode]
      const prev = current?.assets.find(a => a.relativePath === input.relativePath && a.status === 'active')
      const nextVersion = (prev?.currentVersion ?? 0) + 1
      const record = makeAssetRecord(input.projectCode, input.relativePath, decoded, input.contentType, nextVersion)
      if (current !== undefined) {
        overviews[input.projectCode] = {
          ...current,
          assets: [
            ...current.assets.filter(a => a.relativePath !== input.relativePath),
            record,
          ],
        }
      }
      return { asset: record, idempotentReplay: false }
    }),
    downloadAssetToLocal: vi.fn(async () => { throw new Error('unused downloadAssetToLocal') }),
    removeAsset: vi.fn(async () => { throw new Error('unused removeAsset') }),
    retrieveKb: vi.fn(async () => ({ layer: 'all' as const, hits: [], deniedUnverifiedCount: 0, deniedRemovedOrUnauthorizedCount: 0 })),
    readKb: vi.fn(async () => { throw new Error('unused readKb') }),
    submitAssignment: vi.fn(async () => { throw new Error('unused submitAssignment') }),
    cancelAssignment: vi.fn(async () => { throw new Error('unused cancelAssignment') }),
    previewHandoff: vi.fn(async () => { throw new Error('unused previewHandoff') }),
    submitHandoff: vi.fn(async () => { throw new Error('unused submitHandoff') }),
    cancelHandoff: vi.fn(async () => { throw new Error('unused cancelHandoff') }),
    requestDisclosureReview: vi.fn<NonNullable<CloudProjectWorkbenchOps['requestDisclosureReview']>>(async input => ({
      approval: {
        approvalId: 'appr-requested-1',
        projectCode: input.projectCode,
        boundDigest: input.boundDigest,
        destinationAudienceScope: input.destinationAudienceScope,
        requestedByMemberId: 'alice',
        requestedAt: '2026-12-20T10:10:00.000Z',
        sourcePath: input.sourcePath ?? null,
        reason: input.reason ?? null,
        linkedPublicationId: 'pub-req-1',
        approvedByMemberId: null,
        approvedAt: null,
        status: 'pending_review' as const,
      },
      publicationId: 'pub-req-1',
    })),
    ...overrides,
  }
}

function toUtf8ArrayBuffer(text: string): ArrayBuffer {
  const bytes = encodeUtf8Bytes(text)
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return copy.buffer
}

function makeBinaryFile(name: string, bytes: Uint8Array, type: string): File {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return new File([copy.buffer], name, { type })
}

function makeDeferredFile(name: string, size: number, type: string, promise: Promise<ArrayBuffer>): File {
  const file = new File([new Uint8Array(Math.min(size, 16))], name, { type })
  Object.defineProperty(file, 'size', { value: size })
  Object.defineProperty(file, 'arrayBuffer', { value: () => promise })
  return file
}

describe('Cloud Project Vault multiline Markdown and single-file upload', () => {
  it('computes identical SHA-256 across WebCrypto and pure-TS fallback and validates paths and limits', async () => {
    const bytes = encodeUtf8Bytes(WEBKIT_REPRO_MARKDOWN)
    expect(sha256Node(bytes)).toBe(WEBKIT_REPRO_SHA256)
    expect(computeSha256HexFallback(bytes)).toBe(WEBKIT_REPRO_SHA256)
    expect(await computeSha256Hex(bytes)).toBe(WEBKIT_REPRO_SHA256)
    expect(WEBKIT_REPRO_SHA256).not.toBe(CORRUPTED_SINGLE_LINE_SHA256)

    const binarySample = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0x80, 0x0a])
    expect(computeSha256HexFallback(binarySample)).toBe(sha256Node(binarySample))
    expect(await computeSha256Hex(binarySample)).toBe(sha256Node(binarySample))
    expect(Buffer.from(encodeBytesBase64(binarySample), 'base64')).toEqual(Buffer.from(binarySample))

    expect(validateVaultRelativePath('docs/overview.md')).toEqual({
      ok: true,
      relativePath: 'docs/overview.md',
      extension: '.md',
      contentType: 'text/markdown',
    })
    expect(validateVaultRelativePath('reports/Q4.XLSX')).toEqual({
      ok: true,
      relativePath: 'reports/Q4.XLSX',
      extension: '.xlsx',
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    })
    expect(validateVaultRelativePath('../secret.md')).toEqual({ ok: false, reason: 'invalid_path', extension: '' })
    expect(validateVaultRelativePath('/abs/path.md')).toEqual({ ok: false, reason: 'invalid_path', extension: '' })
    expect(validateVaultRelativePath('docs/script.exe')).toEqual({ ok: false, reason: 'unsupported_type', extension: '.exe' })
    expect(validateVaultByteLength(0)).toEqual({ ok: false, reason: 'empty_file' })
    expect(validateVaultByteLength(MAX_VAULT_UPLOAD_BYTES)).toEqual({ ok: true })
    expect(validateVaultByteLength(MAX_VAULT_UPLOAD_BYTES + 1)).toEqual({ ok: false, reason: 'too_large' })

    // Short single-sentence notices omit trailing '.' / '。' across locales.
    for (const key of [
      'cloud.assetUploadHint',
      'cloud.assetUploaded',
      'cloud.assetRenewedApprovalMissing',
      'cloud.assetContinuationReleaseMissing',
      'cloud.assetAmbiguousFileWarn',
      'cloud.assetNarrowDigestWarn',
      'cloud.assetErrorInvalidPath',
      'cloud.assetErrorUnsupportedType',
      'cloud.assetErrorExtensionMismatch',
      'cloud.assetErrorEmptyFile',
      'cloud.assetErrorTooLarge',
      'cloud.assetDigestMismatch',
      'cloud.assetSizeMismatch',
    ] as const) {
      expect(en[key].endsWith('.')).toBe(false)
      expect(zh[key].endsWith('。')).toBe(false)
    }
  })

  it('preserves multiline Markdown, blank lines, Unicode/emoji, and trailing newline with exact SHA-256 in zh and en', async () => {
    for (const lang of ['zh', 'en'] as const) {
      const alpha = makeCloudOverview({ projectCode: 'proj-alpha' })
      const overviews: Record<string, CloudProjectOverview> = { 'proj-alpha': alpha }
      const uploadCalls: CloudProjectAssetUploadInput[] = []
      const baseCloudOps = createCloudOps(overviews)
      const uploadAssetSpy = vi.fn(async (input: CloudProjectAssetUploadInput) => {
        uploadCalls.push(input)
        return baseCloudOps.uploadAsset(input)
      })
      const cloudOps: CloudProjectWorkbenchOps = { ...baseCloudOps, uploadAsset: uploadAssetSpy }
      const toasts: string[] = []

      render(
        <CloudProjectPanel
          projectCode="proj-alpha"
          tenantId="tenant-ngo"
          memberId="alice"
          joinedProjects={[alpha.summary]}
          localWorkspaces={[]}
          activeView="assets"
          t={createTranslator(lang)}
          ops={createStubLocalOps()}
          cloudOps={cloudOps}
          onOpenSession={vi.fn()}
          showOverlayToast={(msg) => {
            toasts.push(msg)
            return true
          }}
        />,
      )

      await waitFor(() => {
        expect(screen.getByTestId('cloud-view-assets')).toBeTruthy()
      })

      const textarea = screen.getByTestId<HTMLTextAreaElement>('cloud-asset-content-textarea')
      expect(textarea.tagName).toBe('TEXTAREA')

      fireEvent.change(screen.getByTestId('cloud-asset-path-input'), { target: { value: 'docs/overview.md' } })
      fireEvent.change(textarea, { target: { value: WEBKIT_REPRO_MARKDOWN } })
      expect(textarea.value).toBe(WEBKIT_REPRO_MARKDOWN)

      fireEvent.click(screen.getByTestId('cloud-asset-upload-btn'))
      await waitFor(() => {
        expect(uploadAssetSpy).toHaveBeenCalledTimes(1)
      })

      const firstCall = uploadCalls[0]!
      const decodedBytes = Buffer.from(firstCall.contentBase64, 'base64')
      expect(decodedBytes.toString('utf8')).toBe(WEBKIT_REPRO_MARKDOWN)
      expect(decodedBytes.toString('utf8').endsWith('\n')).toBe(true)
      expect(sha256Node(decodedBytes)).toBe(WEBKIT_REPRO_SHA256)
      expect(firstCall.projectCode).toBe('proj-alpha')
      expect(firstCall.relativePath).toBe('docs/overview.md')
      expect(firstCall.contentType).toBe('text/markdown')
      expect(firstCall.expectedBaseDigest).toBeNull()
      // Destination relativePath is NEVER misclassified as a local source path or file name!
      expect(firstCall.sourceLocalPath).toBeUndefined()
      expect(firstCall.sourceFileName).toBeUndefined()

      await waitFor(() => {
        expect(screen.getByTestId<HTMLInputElement>('cloud-asset-path-input').value).toBe('')
        expect(screen.getByTestId<HTMLTextAreaElement>('cloud-asset-content-textarea').value).toBe('')
        expect(screen.getAllByText('docs/overview.md').length).toBeGreaterThanOrEqual(1)
      })
      expect(toasts.some(msg => msg.includes('docs/overview.md') && msg.includes(WEBKIT_REPRO_SHA256.slice(0, 12)))).toBe(true)

      // Uploading a second multiline revision to the same path sends atomic expectedBaseDigest.
      const v2Text = `${WEBKIT_REPRO_MARKDOWN}- Follow-up\n`
      fireEvent.change(screen.getByTestId('cloud-asset-path-input'), { target: { value: 'docs/overview.md' } })
      fireEvent.change(screen.getByTestId('cloud-asset-content-textarea'), { target: { value: v2Text } })
      fireEvent.click(screen.getByTestId('cloud-asset-upload-btn'))
      await waitFor(() => {
        expect(uploadAssetSpy).toHaveBeenCalledTimes(2)
      })
      expect(uploadCalls[1]!.expectedBaseDigest).toBe(WEBKIT_REPRO_SHA256)
      expect(Buffer.from(uploadCalls[1]!.contentBase64, 'base64').toString('utf8')).toBe(v2Text)

      cleanup()
    }
  })

  it('pushes a single binary local file with raw bytes, pre-transfer consent, bound workspace evidence, and digest/size verification', async () => {
    const alpha = makeCloudOverview({ projectCode: 'proj-alpha' })
    const overviews: Record<string, CloudProjectOverview> = { 'proj-alpha': alpha }
    const baseCloudOps = createCloudOps(overviews)
    const uploadCalls: CloudProjectAssetUploadInput[] = []
    let tamperMode: 'none' | 'bad_digest' | 'bad_size' = 'none'
    const uploadAssetSpy = vi.fn(async (input: CloudProjectAssetUploadInput): Promise<CloudProjectAssetUploadResult> => {
      uploadCalls.push(input)
      const res = await baseCloudOps.uploadAsset(input)
      if (tamperMode === 'bad_digest') {
        return { ...res, asset: { ...res.asset, currentDigest: '0'.repeat(64) } }
      }
      if (tamperMode === 'bad_size') {
        return { ...res, asset: { ...res.asset, byteLength: res.asset.byteLength + 7 } }
      }
      return res
    })
    const cloudOps: CloudProjectWorkbenchOps = { ...baseCloudOps, uploadAsset: uploadAssetSpy }

    render(
      <CloudProjectPanel
        projectCode="proj-alpha"
        tenantId="tenant-ngo"
        memberId="alice"
        joinedProjects={[alpha.summary]}
        localWorkspaces={[makeWorkspaceView('ws-local-1', 'Local Folder', '/tmp/local-folder')]}
        activeView="assets"
        t={createTranslator('en')}
        ops={createStubLocalOps()}
        cloudOps={cloudOps}
        onOpenSession={vi.fn()}
      />,
    )

    await waitFor(() => {
      expect(screen.getByTestId('cloud-view-assets')).toBeTruthy()
    })

    // Bind local companion folder in composer bar so Host uploadCloudAsset receives sourceWorkspaceId + sourceLocalPath.
    fireEvent.click(screen.getByTestId('exec-mode-local'))
    fireEvent.change(screen.getByTestId('cloud-local-ws-select'), { target: { value: 'ws-local-1' } })

    // Verify single-file input restrictions: exact allowlist, single file only, no folder sync.
    const fileInput = screen.getByTestId<HTMLInputElement>('cloud-asset-file-input')
    expect(fileInput.multiple).toBe(false)
    expect(fileInput.hasAttribute('webkitdirectory')).toBe(false)
    expect(fileInput.accept).toBe('.md,.txt,.csv,.json,.pdf,.xlsx')

    const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a, 0x00, 0xff, 0xfe, 0x80, 0x0d, 0x0a])
    const expectedPdfSha = sha256Node(pdfBytes)
    const pdfFile = makeBinaryFile('field-report.pdf', pdfBytes, 'application/pdf')

    fireEvent.change(fileInput, { target: { files: [pdfFile] } })
    await waitFor(() => {
      expect(screen.getByTestId('cloud-asset-selected-file')).toBeTruthy()
    })

    const selectedCard = screen.getByTestId('cloud-asset-selected-file')
    expect(selectedCard.getAttribute('data-sha256')).toBe(expectedPdfSha)
    expect(selectedCard.getAttribute('data-byte-length')).toBe(String(pdfBytes.byteLength))
    expect(screen.getByTestId('cloud-asset-target-project').textContent).toContain('Coastal Conservation Org / proj-alpha')
    expect(screen.getByTestId<HTMLInputElement>('cloud-asset-path-input').value).toBe('field-report.pdf')

    // Upload stays disabled until explicit local-file consent is checked.
    expect(screen.getByTestId<HTMLButtonElement>('cloud-asset-upload-btn').disabled).toBe(true)
    expect(uploadAssetSpy).not.toHaveBeenCalled()

    // Check explicit pre-transfer consent checkbox; mismatched target extension must be rejected before RPC.
    fireEvent.click(screen.getByTestId('cloud-asset-file-consent'))
    expect(screen.getByTestId<HTMLButtonElement>('cloud-asset-upload-btn').disabled).toBe(false)
    fireEvent.change(screen.getByTestId('cloud-asset-path-input'), { target: { value: 'docs/field-report.md' } })
    fireEvent.click(screen.getByTestId('cloud-asset-upload-btn'))
    await waitFor(() => {
      expect(screen.getByTestId('cloud-project-error').textContent).toContain('must match selected local file (.pdf)')
    })
    expect(uploadAssetSpy).not.toHaveBeenCalled()

    // Restore matching .pdf path and upload.
    fireEvent.change(screen.getByTestId('cloud-asset-path-input'), { target: { value: 'field-report.pdf' } })
    fireEvent.click(screen.getByTestId('cloud-asset-upload-btn'))

    await waitFor(() => {
      expect(uploadAssetSpy).toHaveBeenCalledTimes(1)
    })
    const pdfCall = uploadCalls[0]!
    expect(Buffer.from(pdfCall.contentBase64, 'base64')).toEqual(Buffer.from(pdfBytes))
    expect(pdfCall.contentType).toBe('application/pdf')
    expect(pdfCall.relativePath).toBe('field-report.pdf')
    expect(pdfCall.sourceWorkspaceId).toBe('ws-local-1')
    // Browser <input type="file"> sends bare sourceFileName and NEVER forges a canonical sourceLocalPath.
    expect(pdfCall.sourceFileName).toBe('field-report.pdf')
    expect(pdfCall.sourceLocalPath).toBeUndefined()
    await waitFor(() => {
      expect(screen.queryByTestId('cloud-asset-selected-file')).toBeNull()
    })

    // Corrupted server digest response must fail loudly and keep selection intact.
    tamperMode = 'bad_digest'
    const mdBytes = encodeUtf8Bytes(WEBKIT_REPRO_MARKDOWN)
    fireEvent.change(fileInput, { target: { files: [makeBinaryFile('overview.md', mdBytes, 'text/markdown')] } })
    await waitFor(() => {
      expect(screen.getByTestId('cloud-asset-selected-file').getAttribute('data-sha256')).toBe(WEBKIT_REPRO_SHA256)
    })
    fireEvent.click(screen.getByTestId('cloud-asset-file-consent'))
    fireEvent.click(screen.getByTestId('cloud-asset-upload-btn'))
    await waitFor(() => {
      expect(screen.getByTestId('cloud-project-error').textContent).toContain('Upload digest verification failed')
    })
    expect(screen.getByTestId('cloud-asset-selected-file')).toBeTruthy()

    // Corrupted server byte-length response must also fail loudly and keep selection intact.
    tamperMode = 'bad_size'
    fireEvent.click(screen.getByTestId('cloud-asset-upload-btn'))
    await waitFor(() => {
      expect(screen.getByTestId('cloud-project-error').textContent).toContain('Upload size verification failed')
    })
    expect(screen.getByTestId('cloud-asset-selected-file')).toBeTruthy()
  })

  it('rejects unsupported types, empty/oversized files, unsafe paths, and enforces locally edited continuation approval before transfer', async () => {
    const editedBytes = encodeUtf8Bytes('# Edited continuation\n\nUpdated locally\n')
    const editedSha = sha256Node(editedBytes)
    const activeApproval: CloudProjectDisclosureApprovalView = {
      approvalId: 'appr-auto-matched',
      projectCode: 'proj-alpha',
      boundDigest: editedSha,
      destinationAudienceScope: 'project_members',
      requestedByMemberId: 'alice',
      requestedAt: '2026-12-20T09:00:00.000Z',
      sourcePath: 'docs/existing.md',
      reason: 'Renewed review approved',
      linkedPublicationId: 'pub-1',
      approvedByMemberId: 'carol',
      approvedAt: '2026-12-20T09:05:00.000Z',
      status: 'active',
    }
    const alpha = makeCloudOverview({
      projectCode: 'proj-alpha',
      disclosureApprovals: [activeApproval],
    })
    const overviews: Record<string, CloudProjectOverview> = { 'proj-alpha': alpha }
    const baseCloudOps = createCloudOps(overviews)
    let failFirstUpload = true
    const uploadAssetSpy = vi.fn(async (input: CloudProjectAssetUploadInput) => {
      if (failFirstUpload) {
        failFirstUpload = false
        throw new ProjectWorkbenchRpcError(
          'Renewed manager approval required before upload',
          'desktopProjectWorkspace/failed',
          'RENEWED_REVIEW_REQUIRED',
        )
      }
      return baseCloudOps.uploadAsset(input)
    })
    const cloudOps: CloudProjectWorkbenchOps = { ...baseCloudOps, uploadAsset: uploadAssetSpy }

    render(
      <CloudProjectPanel
        projectCode="proj-alpha"
        tenantId="tenant-ngo"
        memberId="alice"
        joinedProjects={[alpha.summary]}
        localWorkspaces={[]}
        activeView="assets"
        t={createTranslator('en')}
        ops={createStubLocalOps()}
        cloudOps={cloudOps}
        onOpenSession={vi.fn()}
      />,
    )

    await waitFor(() => {
      expect(screen.getByTestId('cloud-view-assets')).toBeTruthy()
    })
    const fileInput = screen.getByTestId<HTMLInputElement>('cloud-asset-file-input')

    // 1. Unsupported extension rejected immediately without reading or calling uploadAsset.
    fireEvent.change(fileInput, { target: { files: [makeBinaryFile('script.exe', new Uint8Array([1, 2]), 'application/octet-stream')] } })
    await waitFor(() => {
      expect(screen.getByTestId('cloud-project-error').textContent).toContain('Unsupported file type (.exe)')
    })
    expect(screen.queryByTestId('cloud-asset-selected-file')).toBeNull()

    // 2. Empty file rejected immediately.
    fireEvent.change(fileInput, { target: { files: [makeBinaryFile('empty.md', new Uint8Array(0), 'text/markdown')] } })
    await waitFor(() => {
      expect(screen.getByTestId('cloud-project-error').textContent).toContain('Cannot upload an empty file')
    })

    // 3. Oversized file (> 25 MiB) rejected immediately before arrayBuffer() is called.
    const arrayBufferSpy = vi.fn(async () => new ArrayBuffer(8))
    const oversizedFile = new File([new Uint8Array(8)], 'huge.pdf', { type: 'application/pdf' })
    Object.defineProperty(oversizedFile, 'size', { value: MAX_VAULT_UPLOAD_BYTES + 1 })
    Object.defineProperty(oversizedFile, 'arrayBuffer', { value: arrayBufferSpy })
    fireEvent.change(fileInput, { target: { files: [oversizedFile] } })
    await waitFor(() => {
      expect(screen.getByTestId('cloud-project-error').textContent).toContain('exceeds the 25 MiB')
    })
    expect(arrayBufferSpy).not.toHaveBeenCalled()

    // 4. Unsafe path traversal in text paste rejected before RPC.
    fireEvent.change(screen.getByTestId('cloud-asset-path-input'), { target: { value: '../escape.md' } })
    fireEvent.change(screen.getByTestId('cloud-asset-content-textarea'), { target: { value: 'escape attempt\n' } })
    fireEvent.click(screen.getByTestId('cloud-asset-upload-btn'))
    await waitFor(() => {
      expect(screen.getByTestId('cloud-project-error').textContent).toContain('safe relative file path')
    })
    expect(uploadAssetSpy).not.toHaveBeenCalled()

    // 5. Select a new unapproved file, mark as locally edited continuation -> blocked until approval ID provided,
    // and one-click Fill Digest populates the Renewed Disclosure Review form below!
    const unapprovedBytes = encodeUtf8Bytes('# Unapproved local edit\n')
    const unapprovedSha = sha256Node(unapprovedBytes)
    fireEvent.change(screen.getByTestId('cloud-asset-path-input'), { target: { value: '' } })
    fireEvent.change(screen.getByTestId('cloud-asset-content-textarea'), { target: { value: '' } })
    fireEvent.change(fileInput, { target: { files: [makeBinaryFile('unapproved.md', unapprovedBytes, 'text/markdown')] } })
    await waitFor(() => {
      expect(screen.getByTestId('cloud-asset-selected-file').getAttribute('data-sha256')).toBe(unapprovedSha)
    })
    fireEvent.click(screen.getByTestId('cloud-asset-file-consent'))
    fireEvent.click(screen.getByTestId('cloud-asset-local-edited-checkbox'))
    expect(screen.getByTestId('cloud-asset-renewed-approval-warn')).toBeTruthy()
    expect(screen.getByTestId<HTMLButtonElement>('cloud-asset-upload-btn').disabled).toBe(true)

    fireEvent.click(screen.getByTestId('cloud-asset-fill-disclosure-btn'))
    expect(screen.getByTestId<HTMLInputElement>('cloud-disclosure-digest-input').value).toBe(unapprovedSha)
    expect(uploadAssetSpy).not.toHaveBeenCalled()

    // 6. Select a locally edited file whose SHA-256 matches an active renewed disclosure approval -> auto-fills approval ID!
    fireEvent.change(fileInput, { target: { files: [makeBinaryFile('existing.md', editedBytes, 'text/markdown')] } })
    await waitFor(() => {
      expect(screen.getByTestId('cloud-asset-selected-file').getAttribute('data-sha256')).toBe(editedSha)
    })
    fireEvent.change(screen.getByTestId('cloud-asset-path-input'), { target: { value: 'docs/existing.md' } })
    fireEvent.click(screen.getByTestId('cloud-asset-file-consent'))
    fireEvent.click(screen.getByTestId('cloud-asset-local-edited-checkbox'))
    expect(screen.getByTestId<HTMLInputElement>('cloud-asset-renewed-approval-input').value).toBe('appr-auto-matched')
    expect(screen.getByTestId<HTMLButtonElement>('cloud-asset-upload-btn').disabled).toBe(false)

    // First attempt fails on Host/server -> preserves selection and retries with the exact same operationId!
    fireEvent.click(screen.getByTestId('cloud-asset-upload-btn'))
    await waitFor(() => {
      expect(screen.getByTestId('cloud-project-error').textContent).toContain('Renewed manager approval required')
    })
    expect(screen.getByTestId('cloud-asset-selected-file')).toBeTruthy()

    fireEvent.click(screen.getByTestId('cloud-asset-upload-btn'))
    await waitFor(() => {
      expect(uploadAssetSpy).toHaveBeenCalledTimes(2)
    })
    const firstReq = uploadAssetSpy.mock.calls[0]![0]
    const secondReq = uploadAssetSpy.mock.calls[1]![0]
    expect(secondReq.operationId).toBe(firstReq.operationId)
    expect(secondReq.disclosure).toEqual({
      origin: 'continuation_artifact',
      locallyModifiedContinuation: true,
      renewedReviewApprovalId: 'appr-auto-matched',
      renewedReviewBoundDigest: editedSha,
    })
  })

  it('handles picker cancel, clear during async read, read failures, project/identity switches, stale completions, and auth drift', async () => {
    const alpha = makeCloudOverview({ projectCode: 'proj-alpha' })
    const beta = makeCloudOverview({ projectCode: 'proj-beta' })
    const overviews: Record<string, CloudProjectOverview> = {
      'proj-alpha': alpha,
      'proj-beta': beta,
    }
    const baseCloudOps = createCloudOps(overviews)
    const pendingUpload = Promise.withResolvers<CloudProjectAssetUploadResult>()
    const pendingLateError = Promise.withResolvers<CloudProjectAssetUploadResult>()
    let uploadMode: 'deferred' | 'late_error' | 'revoked' = 'deferred'
    const uploadAssetSpy = vi.fn(async (_input: CloudProjectAssetUploadInput): Promise<CloudProjectAssetUploadResult> => {
      if (uploadMode === 'revoked') {
        throw new ProjectWorkbenchRpcError('Device certificate revoked', 'desktopProjectWorkspace/failed', 'DEVICE_REVOKED')
      }
      if (uploadMode === 'late_error') {
        return pendingLateError.promise
      }
      return pendingUpload.promise
    })
    const getOverviewSpy = vi.fn((code: string, signal?: AbortSignal) => baseCloudOps.getOverview(code, signal))
    const cloudOps: CloudProjectWorkbenchOps = {
      ...baseCloudOps,
      getOverview: getOverviewSpy,
      uploadAsset: uploadAssetSpy,
    }
    const onAuthOrTenantDrift = vi.fn()
    const joinedProjects = [alpha.summary, beta.summary]
    const localOps = createStubLocalOps()
    const tEn = createTranslator('en')

    const { rerender } = render(
      <CloudProjectPanel
        projectCode="proj-alpha"
        tenantId="tenant-ngo"
        memberId="alice"
        joinedProjects={joinedProjects}
        localWorkspaces={[]}
        activeView="assets"
        t={tEn}
        ops={localOps}
        cloudOps={cloudOps}
        onOpenSession={vi.fn()}
        onAuthOrTenantDrift={onAuthOrTenantDrift}
      />,
    )

    await waitFor(() => {
      expect(screen.getByTestId('cloud-view-assets')).toBeTruthy()
    })

    const fileInput = screen.getByTestId<HTMLInputElement>('cloud-asset-file-input')

    // 1. OS picker cancel (empty FileList) is a clean no-op.
    fireEvent.change(fileInput, { target: { files: [] } })
    expect(screen.queryByTestId('cloud-project-error')).toBeNull()
    expect(screen.queryByTestId('cloud-asset-selected-file')).toBeNull()

    // 2. Cancelling while file.arrayBuffer() is pending aborts UI reading state and drops late resolution.
    const pendingRead = Promise.withResolvers<ArrayBuffer>()
    const slowFile = makeDeferredFile('slow.md', 16, 'text/markdown', pendingRead.promise)
    fireEvent.change(fileInput, { target: { files: [slowFile] } })
    await waitFor(() => {
      expect(screen.getByTestId('cloud-asset-reading-status')).toBeTruthy()
    })
    fireEvent.click(screen.getByTestId('cloud-asset-file-clear'))
    expect(screen.queryByTestId('cloud-asset-reading-status')).toBeNull()
    await act(async () => {
      pendingRead.resolve(toUtf8ArrayBuffer('# Stale after cancel\n'))
      await pendingRead.promise
    })
    expect(screen.queryByTestId('cloud-asset-selected-file')).toBeNull()

    // 3. File read error displays cleanly without wedging reading state.
    const failingFile = makeDeferredFile('broken.md', 16, 'text/markdown', Promise.reject(new Error('Disk I/O failed')))
    fireEvent.change(fileInput, { target: { files: [failingFile] } })
    await waitFor(() => {
      expect(screen.getByTestId('cloud-project-error').textContent).toContain('Disk I/O failed')
    })
    expect(screen.queryByTestId('cloud-asset-reading-status')).toBeNull()

    // 4. Delayed read on proj-alpha resolving AFTER switching to proj-beta is dropped completely.
    const crossProjectRead = Promise.withResolvers<ArrayBuffer>()
    fireEvent.change(fileInput, {
      target: { files: [makeDeferredFile('alpha-secret.md', 24, 'text/markdown', crossProjectRead.promise)] },
    })
    await waitFor(() => {
      expect(screen.getByTestId('cloud-asset-reading-status')).toBeTruthy()
    })
    rerender(
      <CloudProjectPanel
        projectCode="proj-beta"
        tenantId="tenant-ngo"
        memberId="alice"
        joinedProjects={joinedProjects}
        localWorkspaces={[]}
        activeView="assets"
        t={tEn}
        ops={localOps}
        cloudOps={cloudOps}
        onOpenSession={vi.fn()}
        onAuthOrTenantDrift={onAuthOrTenantDrift}
      />,
    )
    await waitFor(() => {
      expect(screen.getByTestId('cloud-view-assets')).toBeTruthy()
    })
    await act(async () => {
      crossProjectRead.resolve(toUtf8ArrayBuffer('# Alpha secret\n'))
      await crossProjectRead.promise
    })
    expect(screen.queryByTestId('cloud-asset-selected-file')).toBeNull()
    expect(screen.getByTestId<HTMLInputElement>('cloud-asset-path-input').value).toBe('')

    // 5. Pending file selection on proj-beta clears on project switch and does NOT resurrect when returning to proj-beta.
    const betaBytes = encodeUtf8Bytes('# Beta file\n')
    fireEvent.change(screen.getByTestId('cloud-asset-file-input'), {
      target: { files: [makeBinaryFile('beta-report.md', betaBytes, 'text/markdown')] },
    })
    await waitFor(() => {
      expect(screen.getByTestId('cloud-asset-selected-file')).toBeTruthy()
      expect(screen.getByTestId<HTMLInputElement>('cloud-asset-path-input').value).toBe('beta-report.md')
    })
    rerender(
      <CloudProjectPanel
        projectCode="proj-alpha"
        tenantId="tenant-ngo"
        memberId="alice"
        joinedProjects={joinedProjects}
        localWorkspaces={[]}
        activeView="assets"
        t={tEn}
        ops={localOps}
        cloudOps={cloudOps}
        onOpenSession={vi.fn()}
        onAuthOrTenantDrift={onAuthOrTenantDrift}
      />,
    )
    await waitFor(() => {
      expect(screen.getByTestId('cloud-view-assets')).toBeTruthy()
    })
    expect(screen.queryByTestId('cloud-asset-selected-file')).toBeNull()
    rerender(
      <CloudProjectPanel
        projectCode="proj-beta"
        tenantId="tenant-ngo"
        memberId="alice"
        joinedProjects={joinedProjects}
        localWorkspaces={[]}
        activeView="assets"
        t={tEn}
        ops={localOps}
        cloudOps={cloudOps}
        onOpenSession={vi.fn()}
        onAuthOrTenantDrift={onAuthOrTenantDrift}
      />,
    )
    await waitFor(() => {
      expect(screen.getByTestId('cloud-view-assets')).toBeTruthy()
    })
    expect(screen.queryByTestId('cloud-asset-selected-file')).toBeNull()
    expect(screen.getByTestId<HTMLInputElement>('cloud-asset-path-input').value).toBe('')

    // 6. Delayed uploadAsset from proj-beta resolving AFTER switching to proj-alpha does not reload or contaminate proj-alpha.
    fireEvent.change(screen.getByTestId('cloud-asset-path-input'), { target: { value: 'docs/late-beta.md' } })
    fireEvent.change(screen.getByTestId('cloud-asset-content-textarea'), { target: { value: '# Late Beta\n' } })
    fireEvent.click(screen.getByTestId('cloud-asset-upload-btn'))
    await waitFor(() => {
      expect(uploadAssetSpy).toHaveBeenCalledTimes(1)
    })
    rerender(
      <CloudProjectPanel
        projectCode="proj-alpha"
        tenantId="tenant-ngo"
        memberId="alice"
        joinedProjects={joinedProjects}
        localWorkspaces={[]}
        activeView="assets"
        t={tEn}
        ops={localOps}
        cloudOps={cloudOps}
        onOpenSession={vi.fn()}
        onAuthOrTenantDrift={onAuthOrTenantDrift}
      />,
    )
    await waitFor(() => {
      expect(screen.getByTestId('cloud-view-assets')).toBeTruthy()
    })
    const overviewCallsBeforeResolve = getOverviewSpy.mock.calls.length
    await act(async () => {
      pendingUpload.resolve({
        asset: makeAssetRecord('proj-beta', 'docs/late-beta.md', encodeUtf8Bytes('# Late Beta\n'), 'text/markdown'),
        idempotentReplay: false,
      })
      await pendingUpload.promise
    })
    expect(getOverviewSpy.mock.calls.length).toBe(overviewCallsBeforeResolve)
    expect(screen.queryByTestId('cloud-project-error')).toBeNull()

    // 6b. Delayed non-auth upload failure from proj-alpha rejecting AFTER switching to proj-beta must not pollute proj-beta.
    uploadMode = 'late_error'
    fireEvent.change(screen.getByTestId('cloud-asset-path-input'), { target: { value: 'docs/fail-alpha.md' } })
    fireEvent.change(screen.getByTestId('cloud-asset-content-textarea'), { target: { value: '# Fail Alpha\n' } })
    fireEvent.click(screen.getByTestId('cloud-asset-upload-btn'))
    await waitFor(() => {
      expect(uploadAssetSpy).toHaveBeenCalledTimes(2)
    })
    rerender(
      <CloudProjectPanel
        projectCode="proj-beta"
        tenantId="tenant-ngo"
        memberId="alice"
        joinedProjects={joinedProjects}
        localWorkspaces={[]}
        activeView="assets"
        t={tEn}
        ops={localOps}
        cloudOps={cloudOps}
        onOpenSession={vi.fn()}
        onAuthOrTenantDrift={onAuthOrTenantDrift}
      />,
    )
    await waitFor(() => {
      expect(screen.getByTestId('cloud-view-assets')).toBeTruthy()
    })
    await act(async () => {
      pendingLateError.reject(new Error('Transient upstream 503 for alpha'))
      await pendingLateError.promise.catch(() => undefined)
    })
    expect(screen.queryByTestId('cloud-project-error')).toBeNull()
    expect(onAuthOrTenantDrift).not.toHaveBeenCalled()

    rerender(
      <CloudProjectPanel
        projectCode="proj-alpha"
        tenantId="tenant-ngo"
        memberId="alice"
        joinedProjects={joinedProjects}
        localWorkspaces={[]}
        activeView="assets"
        t={tEn}
        ops={localOps}
        cloudOps={cloudOps}
        onOpenSession={vi.fn()}
        onAuthOrTenantDrift={onAuthOrTenantDrift}
      />,
    )
    await waitFor(() => {
      expect(screen.getByTestId('cloud-view-assets')).toBeTruthy()
    })

    // 7. Identity change (alice -> bob -> alice on same projectCode) clears pending selections and standalone text drafts.
    fireEvent.change(screen.getByTestId('cloud-asset-path-input'), { target: { value: 'docs/alice-draft.md' } })
    fireEvent.change(screen.getByTestId('cloud-asset-content-textarea'), { target: { value: '# Alice private draft\n' } })
    rerender(
      <CloudProjectPanel
        projectCode="proj-alpha"
        tenantId="tenant-ngo"
        memberId="bob"
        joinedProjects={joinedProjects}
        localWorkspaces={[]}
        activeView="assets"
        t={tEn}
        ops={localOps}
        cloudOps={cloudOps}
        onOpenSession={vi.fn()}
        onAuthOrTenantDrift={onAuthOrTenantDrift}
      />,
    )
    await waitFor(() => {
      expect(screen.getByTestId('cloud-view-assets')).toBeTruthy()
    })
    expect(screen.getByTestId<HTMLInputElement>('cloud-asset-path-input').value).toBe('')
    expect(screen.getByTestId<HTMLTextAreaElement>('cloud-asset-content-textarea').value).toBe('')

    rerender(
      <CloudProjectPanel
        projectCode="proj-alpha"
        tenantId="tenant-ngo"
        memberId="alice"
        joinedProjects={joinedProjects}
        localWorkspaces={[]}
        activeView="assets"
        t={tEn}
        ops={localOps}
        cloudOps={cloudOps}
        onOpenSession={vi.fn()}
        onAuthOrTenantDrift={onAuthOrTenantDrift}
      />,
    )
    await waitFor(() => {
      expect(screen.getByTestId('cloud-view-assets')).toBeTruthy()
    })
    expect(screen.getByTestId<HTMLInputElement>('cloud-asset-path-input').value).toBe('')
    expect(screen.getByTestId<HTMLTextAreaElement>('cloud-asset-content-textarea').value).toBe('')

    // 8. Auth/revocation failure during upload triggers onAuthOrTenantDrift and clears cached server state.
    uploadMode = 'revoked'
    fireEvent.change(screen.getByTestId('cloud-asset-path-input'), { target: { value: 'docs/revoked.md' } })
    fireEvent.change(screen.getByTestId('cloud-asset-content-textarea'), { target: { value: '# Revoked test\n' } })
    fireEvent.click(screen.getByTestId('cloud-asset-upload-btn'))
    await waitFor(() => {
      expect(onAuthOrTenantDrift).toHaveBeenCalledWith('proj-alpha', expect.stringContaining('Device certificate revoked'))
    })
  })

  it('handles recorded downloaded continuations unambiguously: unchanged narrow, modified nested, ambiguous browser picks, unavailable files, and switch clearing', async () => {
    const narrowBytes = encodeUtf8Bytes('# Narrow Source\nConfidential allowlist content\n')
    const narrowSha = sha256Node(narrowBytes)
    const editedBytes = encodeUtf8Bytes('# Edited Nested Continuation\nRevised locally\n')
    const editedSha = sha256Node(editedBytes)
    const origNestedSha = sha256Node(encodeUtf8Bytes('# Original Nested Continuation\n'))

    const continuations: readonly CloudDownloadedContinuationView[] = [
      {
        localPath: '/tmp/downloads/nested/narrow-brief.md',
        fileName: 'narrow-brief.md',
        originProjectCode: 'proj-alpha',
        originRelativePath: 'vault/narrow-brief.md',
        downloadedDigest: narrowSha,
        sourceAudienceScope: 'narrow',
        downloadedAt: 1_734_700_000_000,
        liveState: 'unchanged',
        currentDigest: narrowSha,
        currentByteLength: narrowBytes.byteLength,
        contentType: 'text/markdown',
      },
      {
        localPath: '/tmp/downloads/deep/sub/plan-draft.md',
        fileName: 'plan-draft.md',
        originProjectCode: 'proj-alpha',
        originRelativePath: 'reports/plan-draft.md',
        downloadedDigest: origNestedSha,
        sourceAudienceScope: 'project_members',
        downloadedAt: 1_734_700_001_000,
        liveState: 'modified',
        currentDigest: editedSha,
        currentByteLength: editedBytes.byteLength,
        contentType: 'text/markdown',
      },
      {
        localPath: '/tmp/downloads/gone/missing.md',
        fileName: 'missing.md',
        originProjectCode: 'proj-alpha',
        originRelativePath: 'docs/missing.md',
        downloadedDigest: 'c'.repeat(64),
        sourceAudienceScope: 'project_members',
        downloadedAt: 1_734_700_002_000,
        liveState: 'missing',
        currentDigest: null,
        currentByteLength: null,
        contentType: null,
      },
    ]

    const activeEditedApproval: CloudProjectDisclosureApprovalView = {
      approvalId: 'appr-nested-edited-1',
      projectCode: 'proj-alpha',
      boundDigest: editedSha,
      destinationAudienceScope: 'project_members',
      requestedByMemberId: 'alice',
      requestedAt: '2026-12-20T09:00:00.000Z',
      sourcePath: 'reports/plan-draft.md',
      reason: 'Approved nested continuation edit',
      linkedPublicationId: 'pub-nested-1',
      approvedByMemberId: 'carol',
      approvedAt: '2026-12-20T09:05:00.000Z',
      status: 'active',
    }
    const alpha = makeCloudOverview({
      projectCode: 'proj-alpha',
      disclosureApprovals: [activeEditedApproval],
    })
    const beta = makeCloudOverview({ projectCode: 'proj-beta' })
    const overviews: Record<string, CloudProjectOverview> = {
      'proj-alpha': alpha,
      'proj-beta': beta,
    }
    const baseCloudOps = createCloudOps(overviews)
    const uploadCalls: CloudProjectAssetUploadInput[] = []
    const uploadAssetSpy = vi.fn(async (input: CloudProjectAssetUploadInput): Promise<CloudProjectAssetUploadResult> => {
      uploadCalls.push(input)
      const bytes = input.expectedContinuationDigest === narrowSha ? narrowBytes : editedBytes
      return {
        asset: makeAssetRecord(input.projectCode, input.relativePath, bytes, input.contentType, 2),
        idempotentReplay: false,
      }
    })
    const listContinuationsSpy = vi.fn(async () => continuations)
    const cloudOps: CloudProjectWorkbenchOps = {
      ...baseCloudOps,
      uploadAsset: uploadAssetSpy,
      listDownloadedCloudContinuations: listContinuationsSpy,
    }
    const localOps = createStubLocalOps()
    const tEn = createTranslator('en')

    const { rerender } = render(
      <CloudProjectPanel
        projectCode="proj-alpha"
        tenantId="tenant-ngo"
        memberId="alice"
        joinedProjects={[alpha.summary, beta.summary]}
        localWorkspaces={[]}
        activeView="assets"
        t={tEn}
        ops={localOps}
        cloudOps={cloudOps}
        onOpenSession={vi.fn()}
      />,
    )

    await waitFor(() => {
      expect(screen.getByTestId('cloud-asset-continuation-select')).toBeTruthy()
    })

    // 1. Browser <input type="file"> picking a file whose bare name collides with a recorded nested download
    // shows ambiguity warning and blocks Upload BEFORE calling RPC!
    const fileInput = screen.getByTestId<HTMLInputElement>('cloud-asset-file-input')
    fireEvent.change(fileInput, { target: { files: [makeBinaryFile('plan-draft.md', editedBytes, 'text/markdown')] } })
    await waitFor(() => {
      expect(screen.getByTestId('cloud-asset-ambiguous-file-warn')).toBeTruthy()
    })
    fireEvent.click(screen.getByTestId('cloud-asset-file-consent'))
    expect(screen.getByTestId<HTMLButtonElement>('cloud-asset-upload-btn').disabled).toBe(true)
    expect(uploadAssetSpy).not.toHaveBeenCalled()

    // 2. Browser <input type="file"> picking an unchanged narrow-audience file (even renamed!)
    // shows narrow-digest warning and blocks silent widening!
    fireEvent.change(fileInput, { target: { files: [makeBinaryFile('renamed-copy.md', narrowBytes, 'text/markdown')] } })
    await waitFor(() => {
      expect(screen.getByTestId('cloud-asset-narrow-digest-warn')).toBeTruthy()
    })
    fireEvent.click(screen.getByTestId('cloud-asset-file-consent'))
    expect(screen.getByTestId<HTMLButtonElement>('cloud-asset-upload-btn').disabled).toBe(true)
    expect(uploadAssetSpy).not.toHaveBeenCalled()

    // 3. Selecting the unchanged narrow continuation defaults to 'narrow' audience; widening requires explicit release ID!
    fireEvent.change(screen.getByTestId('cloud-asset-continuation-select'), {
      target: { value: '/tmp/downloads/nested/narrow-brief.md' },
    })
    const contCard = screen.getByTestId('cloud-asset-selected-continuation')
    expect(contCard.getAttribute('data-source-audience')).toBe('narrow')
    expect(contCard.getAttribute('data-sha256')).toBe(narrowSha)
    expect(screen.getByTestId<HTMLSelectElement>('cloud-asset-continuation-audience-select').value).toBe('narrow')

    fireEvent.click(screen.getByTestId('cloud-asset-continuation-consent'))
    fireEvent.change(screen.getByTestId('cloud-asset-continuation-audience-select'), {
      target: { value: 'project_members' },
    })
    expect(screen.getByTestId('cloud-asset-explicit-release-warn')).toBeTruthy()
    expect(screen.getByTestId<HTMLButtonElement>('cloud-asset-upload-btn').disabled).toBe(true)

    fireEvent.click(screen.getByTestId('cloud-asset-fill-disclosure-btn'))
    expect(screen.getByTestId<HTMLInputElement>('cloud-disclosure-digest-input').value).toBe(narrowSha)

    // Keeping 'narrow' audience allows upload with exact recorded sourceLocalPath and TOCTOU digest!
    fireEvent.change(screen.getByTestId('cloud-asset-continuation-audience-select'), {
      target: { value: 'narrow' },
    })
    expect(screen.getByTestId<HTMLButtonElement>('cloud-asset-upload-btn').disabled).toBe(false)
    fireEvent.click(screen.getByTestId('cloud-asset-upload-btn'))
    await waitFor(() => {
      expect(uploadAssetSpy).toHaveBeenCalledTimes(1)
    })
    expect(uploadCalls[0]).toMatchObject({
      projectCode: 'proj-alpha',
      relativePath: 'vault/narrow-brief.md',
      contentBase64: '',
      sourceLocalPath: '/tmp/downloads/nested/narrow-brief.md',
      expectedContinuationDigest: narrowSha,
      destinationAudienceScope: 'narrow',
      disclosure: {
        origin: 'continuation_artifact',
        sourceAudienceScope: 'narrow',
        sourceDigests: [narrowSha],
      },
    })

    // 4. Selecting the locally modified nested continuation auto-matches active approval and sends full disclosure!
    fireEvent.change(screen.getByTestId('cloud-asset-continuation-select'), {
      target: { value: '/tmp/downloads/deep/sub/plan-draft.md' },
    })
    expect(screen.getByTestId<HTMLInputElement>('cloud-asset-renewed-approval-input').value).toBe('appr-nested-edited-1')
    fireEvent.click(screen.getByTestId('cloud-asset-continuation-consent'))
    fireEvent.click(screen.getByTestId('cloud-asset-upload-btn'))
    await waitFor(() => {
      expect(uploadAssetSpy).toHaveBeenCalledTimes(2)
    })
    expect(uploadCalls[1]).toMatchObject({
      projectCode: 'proj-alpha',
      relativePath: 'reports/plan-draft.md',
      contentBase64: '',
      sourceLocalPath: '/tmp/downloads/deep/sub/plan-draft.md',
      expectedContinuationDigest: editedSha,
      destinationAudienceScope: 'project_members',
      disclosure: {
        origin: 'continuation_artifact',
        locallyModifiedContinuation: true,
        sourceAudienceScope: 'project_members',
        sourceDigests: [origNestedSha],
        renewedReviewApprovalId: 'appr-nested-edited-1',
        renewedReviewBoundDigest: editedSha,
      },
    })

    // 5. Selecting a missing recorded continuation displays unavailable warning and disables Upload.
    fireEvent.change(screen.getByTestId('cloud-asset-continuation-select'), {
      target: { value: '/tmp/downloads/gone/missing.md' },
    })
    expect(screen.getByTestId('cloud-asset-continuation-unavailable')).toBeTruthy()
    expect(screen.getByTestId<HTMLButtonElement>('cloud-asset-upload-btn').disabled).toBe(true)

    // 6. Switching project clears pending continuation selection cleanly!
    rerender(
      <CloudProjectPanel
        projectCode="proj-beta"
        tenantId="tenant-ngo"
        memberId="alice"
        joinedProjects={[alpha.summary, beta.summary]}
        localWorkspaces={[]}
        activeView="assets"
        t={tEn}
        ops={localOps}
        cloudOps={cloudOps}
        onOpenSession={vi.fn()}
      />,
    )
    await waitFor(() => {
      expect(screen.getByTestId('cloud-view-assets')).toBeTruthy()
    })
    expect(screen.queryByTestId('cloud-asset-selected-continuation')).toBeNull()
    expect(screen.getByTestId<HTMLInputElement>('cloud-asset-path-input').value).toBe('')
  })

  it('enforces cross-project continuation release, vault visibility copy (en/zh), scope-change consent/approval refresh, and source-project review routing', async () => {
    const alphaMembersBytes = encodeUtf8Bytes('# Alpha Confidential Brief\nOnly proj-alpha.\n')
    const alphaMembersSha = sha256Node(alphaMembersBytes)
    const editedNarrowOrigSha = sha256Node(encodeUtf8Bytes('# Alpha Narrow Original\n'))
    const editedNarrowBytes = encodeUtf8Bytes('# Alpha Narrow Modified\n')
    const editedNarrowSha = sha256Node(editedNarrowBytes)

    const continuations: readonly CloudDownloadedContinuationView[] = [
      {
        localPath: '/tmp/downloads/alpha-members.md',
        fileName: 'alpha-members.md',
        originProjectCode: 'proj-alpha',
        originRelativePath: 'vault/alpha-members.md',
        downloadedDigest: alphaMembersSha,
        sourceAudienceScope: 'project_members',
        downloadedAt: 1_734_700_010_000,
        liveState: 'unchanged',
        currentDigest: alphaMembersSha,
        currentByteLength: alphaMembersBytes.byteLength,
        contentType: 'text/markdown',
      },
      {
        localPath: '/tmp/downloads/alpha-narrow-edited.md',
        fileName: 'alpha-narrow-edited.md',
        originProjectCode: 'proj-alpha',
        originRelativePath: 'vault/alpha-narrow-edited.md',
        downloadedDigest: editedNarrowOrigSha,
        sourceAudienceScope: 'narrow',
        downloadedAt: 1_734_700_011_000,
        liveState: 'modified',
        currentDigest: editedNarrowSha,
        currentByteLength: editedNarrowBytes.byteLength,
        contentType: 'text/markdown',
      },
    ]

    const narrowOnlyApproval: CloudProjectDisclosureApprovalView = {
      approvalId: 'appr-narrow-only-1',
      projectCode: 'proj-alpha',
      destinationProjectCode: 'proj-alpha',
      boundDigest: editedNarrowSha,
      destinationAudienceScope: 'narrow',
      requestedByMemberId: 'bob',
      requestedAt: '2026-12-20T10:00:00.000Z',
      sourcePath: 'vault/alpha-narrow-edited.md',
      reason: 'Narrow only edit approval',
      linkedPublicationId: 'pub-narrow-only-1',
      approvedByMemberId: 'carol',
      approvedAt: '2026-12-20T10:01:00.000Z',
      status: 'active',
    }
    const betaSelfApproval: CloudProjectDisclosureApprovalView = {
      approvalId: 'appr-beta-self-1',
      projectCode: 'proj-beta',
      destinationProjectCode: 'proj-beta',
      boundDigest: alphaMembersSha,
      destinationAudienceScope: 'project_members',
      requestedByMemberId: 'bob',
      requestedAt: '2026-12-20T10:02:00.000Z',
      sourcePath: 'vault/alpha-members.md',
      reason: 'Wrong destination self-approval',
      linkedPublicationId: 'pub-beta-self-1',
      approvedByMemberId: 'dave',
      approvedAt: '2026-12-20T10:03:00.000Z',
      status: 'active',
    }
    const alphaToBetaRelease: CloudProjectDisclosureApprovalView = {
      approvalId: 'appr-alpha-to-beta-ok',
      projectCode: 'proj-alpha',
      destinationProjectCode: 'proj-beta',
      boundDigest: alphaMembersSha,
      destinationAudienceScope: 'project_members',
      requestedByMemberId: 'bob',
      requestedAt: '2026-12-20T10:04:00.000Z',
      sourcePath: 'vault/alpha-members.md',
      reason: 'Carol released alpha-members to proj-beta',
      linkedPublicationId: 'pub-alpha-beta-1',
      approvedByMemberId: 'carol',
      approvedAt: '2026-12-20T10:05:00.000Z',
      status: 'active',
    }

    const alpha = makeCloudOverview({
      projectCode: 'proj-alpha',
      disclosureApprovals: [narrowOnlyApproval],
    })
    const beta = makeCloudOverview({
      projectCode: 'proj-beta',
      disclosureApprovals: [betaSelfApproval],
    })
    const overviews: Record<string, CloudProjectOverview> = {
      'proj-alpha': alpha,
      'proj-beta': beta,
    }
    const baseCloudOps = createCloudOps(overviews)
    const uploadCalls: CloudProjectAssetUploadInput[] = []
    const uploadAssetSpy = vi.fn(async (input: CloudProjectAssetUploadInput): Promise<CloudProjectAssetUploadResult> => {
      uploadCalls.push(input)
      return {
        asset: makeAssetRecord(input.projectCode, input.relativePath, alphaMembersBytes, input.contentType, 1),
        idempotentReplay: false,
      }
    })
    const requestDisclosureReviewSpy = vi.fn(async (input: Parameters<NonNullable<CloudProjectWorkbenchOps['requestDisclosureReview']>>[0]) => ({
      approval: {
        approvalId: 'appr-new-req',
        projectCode: input.projectCode,
        destinationProjectCode: input.destinationProjectCode ?? input.projectCode,
        boundDigest: input.boundDigest,
        destinationAudienceScope: input.destinationAudienceScope,
        requestedByMemberId: 'bob',
        requestedAt: '2026-12-20T10:06:00.000Z',
        sourcePath: input.sourcePath ?? null,
        reason: input.reason ?? null,
        linkedPublicationId: 'pub-new-req',
        approvedByMemberId: null,
        approvedAt: null,
        status: 'pending_review' as const,
      },
      publicationId: 'pub-new-req',
    }))
    let alphaApprovalsResponse: readonly CloudProjectDisclosureApprovalView[] = [narrowOnlyApproval]
    const listDisclosureApprovalsSpy = vi.fn(async (code: string) => (
      code === 'proj-alpha' ? alphaApprovalsResponse : [betaSelfApproval]
    ))
    const cloudOps: CloudProjectWorkbenchOps = {
      ...baseCloudOps,
      uploadAsset: uploadAssetSpy,
      listDownloadedCloudContinuations: vi.fn(async () => continuations),
      requestDisclosureReview: requestDisclosureReviewSpy,
      listDisclosureApprovals: listDisclosureApprovalsSpy,
    }
    const localOps = createStubLocalOps()
    const tEn = createTranslator('en')
    const tZh = createTranslator('zh')

    const { rerender } = render(
      <CloudProjectPanel
        projectCode="proj-beta"
        tenantId="tenant-ngo"
        memberId="bob"
        joinedProjects={[alpha.summary, beta.summary]}
        localWorkspaces={[]}
        activeView="assets"
        t={tEn}
        ops={localOps}
        cloudOps={cloudOps}
        onOpenSession={vi.fn()}
      />,
    )

    await waitFor(() => {
      expect(screen.getByTestId('cloud-asset-vault-visibility-note')).toBeTruthy()
    })
    // 1. UI clearly explains what authorized vault members see and what disclosure scope controls (EN + ZH).
    expect(screen.getByTestId('cloud-asset-vault-visibility-note').textContent).toContain('Authorized members of proj-beta')
    expect(screen.getByTestId('cloud-asset-vault-visibility-note').textContent).toContain('Disclosure scope controls')

    // 2. Browser <input type="file"> picking unchanged proj-alpha project_members file inside proj-beta is blocked BEFORE RPC!
    const fileInput = screen.getByTestId<HTMLInputElement>('cloud-asset-file-input')
    fireEvent.change(fileInput, { target: { files: [makeBinaryFile('renamed-alpha.md', alphaMembersBytes, 'text/markdown')] } })
    await waitFor(() => {
      expect(screen.getByTestId('cloud-asset-narrow-digest-warn')).toBeTruthy()
    })
    expect(screen.getByTestId('cloud-asset-narrow-digest-warn').textContent).toContain('proj-alpha')
    fireEvent.click(screen.getByTestId('cloud-asset-file-consent'))
    expect(screen.getByTestId<HTMLButtonElement>('cloud-asset-upload-btn').disabled).toBe(true)
    expect(uploadAssetSpy).not.toHaveBeenCalled()

    // 3. Selecting proj-alpha continuation inside proj-beta requires source-project release EVEN with equal project_members scope,
    //    never auto-fills proj-beta's self-approval, and routes Fill Digest in Review Form to proj-alpha -> proj-beta!
    fireEvent.change(screen.getByTestId('cloud-asset-continuation-select'), {
      target: { value: '/tmp/downloads/alpha-members.md' },
    })
    await waitFor(() => {
      expect(screen.getByTestId('cloud-asset-explicit-release-warn')).toBeTruthy()
    })
    expect(screen.getByTestId<HTMLInputElement>('cloud-asset-explicit-release-input').value).toBe('')
    expect(screen.getByTestId('cloud-asset-continuation-audience-hint').textContent).toContain('proj-beta')
    fireEvent.click(screen.getByTestId('cloud-asset-continuation-consent'))
    expect(screen.getByTestId<HTMLButtonElement>('cloud-asset-upload-btn').disabled).toBe(true)

    fireEvent.click(screen.getByTestId('cloud-asset-fill-disclosure-btn'))
    expect(screen.getByTestId('cloud-disclosure-route-note').textContent).toContain('proj-alpha')
    expect(screen.getByTestId('cloud-disclosure-route-note').textContent).toContain('proj-beta')
    fireEvent.click(screen.getByTestId('cloud-disclosure-request-btn'))
    await waitFor(() => {
      expect(requestDisclosureReviewSpy).toHaveBeenCalledWith(expect.objectContaining({
        projectCode: 'proj-alpha',
        destinationProjectCode: 'proj-beta',
        boundDigest: alphaMembersSha,
        destinationAudienceScope: 'project_members',
      }))
    })

    // 4. Changing disclosure scope invalidates prior pre-transfer consent until re-confirmed for the new scope!
    fireEvent.change(screen.getByTestId('cloud-asset-continuation-audience-select'), {
      target: { value: 'organization_wide' },
    })
    expect(screen.getByTestId<HTMLInputElement>('cloud-asset-continuation-consent').checked).toBe(false)
    fireEvent.change(screen.getByTestId('cloud-asset-continuation-audience-select'), {
      target: { value: 'project_members' },
    })

    // 5. Once Carol's proj-alpha -> proj-beta release is active, selecting it auto-fills ONLY Carol's release and uploads cleanly!
    alphaApprovalsResponse = [narrowOnlyApproval, alphaToBetaRelease]
    fireEvent.change(screen.getByTestId('cloud-asset-continuation-select'), { target: { value: '' } })
    fireEvent.change(screen.getByTestId('cloud-asset-continuation-select'), {
      target: { value: '/tmp/downloads/alpha-members.md' },
    })
    await waitFor(() => {
      expect(screen.getByTestId<HTMLInputElement>('cloud-asset-explicit-release-input').value).toBe('appr-alpha-to-beta-ok')
    })
    fireEvent.click(screen.getByTestId('cloud-asset-continuation-consent'))
    expect(screen.getByTestId<HTMLButtonElement>('cloud-asset-upload-btn').disabled).toBe(false)
    fireEvent.click(screen.getByTestId('cloud-asset-upload-btn'))
    await waitFor(() => {
      expect(uploadAssetSpy).toHaveBeenCalledTimes(1)
    })
    expect(uploadCalls[0]).toMatchObject({
      projectCode: 'proj-beta',
      sourceLocalPath: '/tmp/downloads/alpha-members.md',
      expectedContinuationDigest: alphaMembersSha,
      destinationAudienceScope: 'project_members',
      disclosure: {
        origin: 'continuation_artifact',
        sourceAudienceScope: 'project_members',
        sourceOrigins: [{ projectCode: 'proj-alpha', audienceScope: 'project_members' }],
        explicitReleaseApprovalId: 'appr-alpha-to-beta-ok',
      },
    })

    // 6. Low observation #1: widening modified narrow continuation on proj-alpha clears stale narrow-only renewedApprovalId!
    rerender(
      <CloudProjectPanel
        projectCode="proj-alpha"
        tenantId="tenant-ngo"
        memberId="bob"
        joinedProjects={[alpha.summary, beta.summary]}
        localWorkspaces={[]}
        activeView="assets"
        t={tZh}
        ops={localOps}
        cloudOps={cloudOps}
        onOpenSession={vi.fn()}
      />,
    )
    await waitFor(() => {
      expect(screen.getByTestId('cloud-asset-vault-visibility-note').textContent).toContain('proj-alpha')
    })
    expect(screen.getByTestId('cloud-asset-vault-visibility-note').textContent).toContain('披露范围')

    fireEvent.change(screen.getByTestId('cloud-asset-continuation-select'), {
      target: { value: '/tmp/downloads/alpha-narrow-edited.md' },
    })
    expect(screen.getByTestId<HTMLInputElement>('cloud-asset-renewed-approval-input').value).toBe('appr-narrow-only-1')
    fireEvent.change(screen.getByTestId('cloud-asset-continuation-audience-select'), {
      target: { value: 'project_members' },
    })
    expect(screen.getByTestId<HTMLInputElement>('cloud-asset-renewed-approval-input').value).toBe('')
    expect(screen.getByTestId('cloud-asset-renewed-approval-warn')).toBeTruthy()
    expect(screen.getByTestId('cloud-asset-explicit-release-warn')).toBeTruthy()
    expect(screen.getByTestId<HTMLButtonElement>('cloud-asset-upload-btn').disabled).toBe(true)
  })
})
