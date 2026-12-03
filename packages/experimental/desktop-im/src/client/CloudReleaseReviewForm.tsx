/**
 * Release review & submission form replacing raw comma-separated path inputs with
 * an interactive workspace file picker + upload preview, Linux inventory dropdowns
 * with automatic single-choice selection, explicit local-only capability warnings,
 * narrowest default audience, explicit organization-wide confirmation, and
 * Feishu-independent member publication request submission.
 *
 * @module @deepseek-ai/dsh-experimental-desktop-im/client/CloudReleaseReviewForm
 */

import { useEffect, useRef, useState } from 'react'
import type {
  CloudAudienceScope,
  CloudOrgConnectionSummary,
  CloudPreflightInput,
  CloudPreflightResult,
  CloudPublicationRequestSubmitInput,
  CloudPublicationRequestSubmitResult,
  CloudReviewedFileEvidence,
  CloudValidationReportClient,
  LinuxCapabilitiesSnapshot,
  PublishCandidate,
  WorkspaceReleaseFileCandidate,
  WorkspaceReleaseFileListResult,
} from '../cloud-publish-schema.ts'
import type { ImLocaleKey } from './locales.ts'
import css from './ImSettings.module.css'

type Translation = (key: ImLocaleKey) => string

/** Typed client error raised when the Host rejects a review action because reviewed workspace files changed. */
export class CloudReviewedFilesMismatchError extends Error {
  /**
   * @param message - Diagnostic summary returned by the Host.
   */
  constructor(message: string) {
    super(message)
    this.name = 'CloudReviewedFilesMismatchError'
  }
}

function isReviewedFilesMismatchError(error: unknown): boolean {
  if (error instanceof CloudReviewedFilesMismatchError) return true
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'desktopIm/cloud-reviewed-files-mismatch'
}

/** Companion operations required by the release review and submission form. */
export interface CloudReleaseReviewActions {
  pickDirectory(this: void): Promise<string | null>
  listWorkspaceFiles(this: void, workspaceDir: string): Promise<WorkspaceReleaseFileListResult>
  preflight(this: void, input: CloudPreflightInput): Promise<CloudPreflightResult>
  validateOnServer(this: void, input: CloudPreflightInput): Promise<{
    readonly desktopPreflight: CloudValidationReportClient
    readonly linuxValidation: CloudValidationReportClient
  }>
  submitPublicationRequest(this: void, input: CloudPublicationRequestSubmitInput): Promise<CloudPublicationRequestSubmitResult>
}

function formatFileReason(reason: string | undefined, t: Translation): string {
  if (!reason) return ''
  if (reason === 'symlink_not_allowed') return t('cloudReviewFileReasonSymlink')
  if (reason === 'binary_file_not_supported') return t('cloudReviewFileReasonBinary')
  if (reason.startsWith('exceeds_max_file_bytes')) return t('cloudReviewFileReasonOversized')
  return t('cloudReviewFileReasonUnsafe')
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  return `${(bytes / 1024).toFixed(1)} KB`
}

/**
 * Render the interactive release review, file picker preview, capability check,
 * and member publication submission form.
 *
 * @param props - Candidate list, Linux inventory, org state, companion actions, and submission callback.
 * @returns Accessible release review and submission panel.
 */
export function CloudReleaseReviewForm({
  candidates,
  capabilities,
  orgStatus,
  actions,
  onSubmitted,
  t,
}: {
  candidates: readonly PublishCandidate[]
  capabilities: LinuxCapabilitiesSnapshot | null
  orgStatus: CloudOrgConnectionSummary | null
  actions: CloudReleaseReviewActions
  onSubmitted: (result: CloudPublicationRequestSubmitResult) => void
  t: Translation
}) {
  const initialDraftKey = orgStatus?.draft ? `${orgStatus.draft.sourceKind}:${orgStatus.draft.sourceId}` : ''
  const [selectedKey, setSelectedKey] = useState(initialDraftKey)
  const [workspaceDir, setWorkspaceDir] = useState(orgStatus?.draft?.workspaceDir ?? '')
  const [scannedWorkspaceDir, setScannedWorkspaceDir] = useState<string | null>(null)
  const [scannedFiles, setScannedFiles] = useState<readonly WorkspaceReleaseFileCandidate[]>([])
  const [selectedPaths, setSelectedPaths] = useState<readonly string[]>([])
  const [guidelinesFile, setGuidelinesFile] = useState('guidelines.md')
  const scanGenRef = useRef(0)
  const appliedDraftRef = useRef<string | null>(null)

  const projects = capabilities?.authorizedProjects ?? orgStatus?.authorizedProjects ?? []
  const modelRoutes = capabilities?.availableModelRoutes ?? []
  const credRefs = capabilities?.provisionedModelCredentialRefs ?? []

  const [projectCode, setProjectCode] = useState(projects.length === 1 ? (projects[0] ?? '') : '')
  const [selectedModelKey, setSelectedModelKey] = useState(
    modelRoutes.length === 1 && modelRoutes[0] ? `${modelRoutes[0].provider}::${modelRoutes[0].model}` : '',
  )
  const [modelCredentialRef, setModelCredentialRef] = useState(credRefs.length === 1 ? (credRefs[0] ?? '') : '')

  const [stripLocalOnly, setStripLocalOnly] = useState(true)
  const [audienceScope, setAudienceScope] = useState<CloudAudienceScope>(orgStatus?.draft?.audienceScope ?? 'narrow')
  const [orgWideConfirmed, setOrgWideConfirmed] = useState(false)
  const [groupReadable, setGroupReadable] = useState(false)

  const [preflightResult, setPreflightResult] = useState<CloudPreflightResult | null>(null)
  const [linuxValidation, setLinuxValidation] = useState<CloudValidationReportClient | null>(null)
  const [submittedResult, setSubmittedResult] = useState<CloudPublicationRequestSubmitResult | null>(null)
  const [busy, setBusy] = useState(false)
  const [scanning, setScanning] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  // Automatic single-choice inventory selection whenever Linux capabilities arrive or update.
  useEffect(() => {
    if (projects.length === 1 && projects[0] && !projectCode) setProjectCode(projects[0])
    if (modelRoutes.length === 1 && modelRoutes[0] && !selectedModelKey) {
      setSelectedModelKey(`${modelRoutes[0].provider}::${modelRoutes[0].model}`)
    }
    if (credRefs.length === 1 && credRefs[0] && !modelCredentialRef) setModelCredentialRef(credRefs[0])
  }, [projects, modelRoutes, credRefs, projectCode, selectedModelKey, modelCredentialRef])

  useEffect(() => {
    if (!selectedKey && candidates[0]) {
      setSelectedKey(`${candidates[0].kind}:${candidates[0].id}`)
    }
  }, [candidates, selectedKey])

  // Apply persisted draft metadata when it arrives or changes, invalidating stale previews
  // until the draft's exact workspace directory is freshly scanned and verified.
  useEffect(() => {
    const draft = orgStatus?.draft
    if (!draft) return
    const draftStamp = `${draft.sourceKind}:${draft.sourceId}:${draft.workspaceDir ?? ''}:${draft.savedAt}`
    if (appliedDraftRef.current === draftStamp) return
    appliedDraftRef.current = draftStamp
    scanGenRef.current += 1
    setSelectedKey(`${draft.sourceKind}:${draft.sourceId}`)
    if (draft.audienceScope) {
      setAudienceScope(draft.audienceScope)
      if (draft.audienceScope !== 'organization_wide') setOrgWideConfirmed(false)
    }
    if (draft.workspaceDir) {
      setWorkspaceDir(draft.workspaceDir)
    }
    setScannedWorkspaceDir(null)
    setScannedFiles([])
    setSelectedPaths([])
    setPreflightResult(null)
    setLinuxValidation(null)
    setSubmittedResult(null)
  }, [orgStatus?.draft])

  const selectedCandidate = candidates.find(item => `${item.kind}:${item.id}` === selectedKey) ?? candidates[0] ?? null
  const localOnlyDeps = selectedCandidate
    ? Array.from(new Set(selectedCandidate.seats.flatMap(seat => seat.localOnlyDependencies)))
    : []

  const normalizedWorkspaceDir = workspaceDir.trim()
  const scanMatchesWorkspace = Boolean(
    normalizedWorkspaceDir && scannedWorkspaceDir && scannedWorkspaceDir === normalizedWorkspaceDir,
  )
  const selectedPathSet = new Set(selectedPaths)
  const selectedFileRecords = scanMatchesWorkspace
    ? scannedFiles.filter(f => f.selectable && selectedPathSet.has(f.relativePath))
    : []
  const totalSelectedBytes = selectedFileRecords.reduce((acc, f) => acc + f.bytes, 0)
  const previewBound = Boolean(
    scanMatchesWorkspace
    && selectedPaths.length > 0
    && selectedPathSet.size === selectedPaths.length
    && selectedFileRecords.length === selectedPaths.length
    && selectedFileRecords.every(f => f.selectable && typeof f.sha256 === 'string' && f.sha256.length === 64),
  )

  const invalidateReviewChecks = () => {
    setPreflightResult(null)
    setLinuxValidation(null)
    setSubmittedResult(null)
  }

  const handleWorkspaceDirChange = (nextDir: string) => {
    scanGenRef.current += 1
    setScanning(false)
    setWorkspaceDir(nextDir)
    setScannedWorkspaceDir(null)
    setScannedFiles([])
    setSelectedPaths([])
    invalidateReviewChecks()
    setErrorMsg(null)
  }

  const resolvedRoute = (() => {
    const [provider, model] = selectedModelKey.split('::')
    if (provider && model) return { provider, model }
    return modelRoutes[0] ?? { provider: 'deepseek-official', model: 'deepseek-chat' }
  })()

  const run = async (work: () => Promise<void>) => {
    setBusy(true)
    setErrorMsg(null)
    try {
      await work()
    } catch (error) {
      setErrorMsg(error instanceof Error ? error.message : t('cloudActionError'))
    } finally {
      setBusy(false)
    }
  }

  const scanWorkspace = async (dir: string, preferredPaths?: readonly string[]) => {
    const trimmed = dir.trim()
    const myGen = ++scanGenRef.current
    setScanning(true)
    setErrorMsg(null)
    setWorkspaceDir(trimmed)
    setScannedWorkspaceDir(null)
    setScannedFiles([])
    setSelectedPaths([])
    invalidateReviewChecks()
    try {
      const res = await actions.listWorkspaceFiles(trimmed)
      if (scanGenRef.current !== myGen) return
      const canonicalDir = res.workspaceDir.trim()
      setWorkspaceDir(canonicalDir)
      setScannedWorkspaceDir(canonicalDir)
      setScannedFiles(res.files)
      const selectablePaths = res.files.filter(f => f.selectable).map(f => f.relativePath)
      const preferredValid = Array.from(new Set((preferredPaths ?? []).filter(p => selectablePaths.includes(p))))
      const nextSelected = preferredValid.length > 0
        ? preferredValid
        : selectablePaths.includes('guidelines.md')
          ? ['guidelines.md']
          : selectablePaths.slice(0, 1)
      setSelectedPaths(nextSelected)
      if (nextSelected[0]) setGuidelinesFile(nextSelected[0])
      invalidateReviewChecks()
    } catch (error) {
      if (scanGenRef.current !== myGen) return
      setErrorMsg(error instanceof Error ? error.message : t('cloudActionError'))
    } finally {
      if (scanGenRef.current === myGen) setScanning(false)
    }
  }

  const toggleFile = (relativePath: string) => {
    if (!scanMatchesWorkspace) return
    setSelectedPaths((prev) => {
      const next = prev.includes(relativePath)
        ? prev.filter(p => p !== relativePath)
        : [...prev, relativePath]
      if (!next.includes(guidelinesFile) && next[0]) {
        setGuidelinesFile(next[0])
      }
      return next
    })
    invalidateReviewChecks()
  }

  const buildReviewedFiles = (): CloudReviewedFileEvidence[] => {
    if (!previewBound || !scannedWorkspaceDir) throw new Error(t('cloudReviewScanRequired'))
    const byPath = new Map(selectedFileRecords.map(f => [f.relativePath, f]))
    return selectedPaths.map((relativePath) => {
      const record = byPath.get(relativePath)
      if (!record || !record.selectable || typeof record.sha256 !== 'string' || record.sha256.length !== 64) {
        throw new Error(t('cloudReviewScanRequired'))
      }
      return {
        relativePath: record.relativePath,
        bytes: record.bytes,
        sha256: record.sha256,
      }
    })
  }

  const buildPreflightInput = (): CloudPreflightInput & { reviewedFiles: CloudReviewedFileEvidence[] } => {
    if (!selectedCandidate) throw new Error(t('cloudCandidateEmpty'))
    if (!previewBound || !scannedWorkspaceDir) throw new Error(t('cloudReviewScanRequired'))
    const reviewedFiles = buildReviewedFiles()
    return {
      sourceKind: selectedCandidate.kind,
      sourceId: selectedCandidate.id,
      workspaceDir: scannedWorkspaceDir,
      selectedRelativePaths: [...selectedPaths],
      reviewedFiles,
      ...(groupReadable ? { groupReadablePaths: [...selectedPaths] } : {}),
      guidelinesFile: guidelinesFile.trim() || selectedPaths[0] || 'guidelines.md',
      projectCode: projectCode.trim(),
      defaultModelRoute: resolvedRoute,
      defaultModelCredentialRef: modelCredentialRef.trim(),
      stripLocalOnlyCapabilities: stripLocalOnly,
      desiredAudience: {
        dmMode: 'verified_grant_only',
        groupReadable,
        groupDeliveryPolicy: groupReadable ? 'group_notice_and_dm' : 'dm_only',
      },
    }
  }

  const applyRefreshedScan = (fresh: WorkspaceReleaseFileListResult) => {
    const freshDir = fresh.workspaceDir.trim()
    const freshByPath = new Map(fresh.files.map(f => [f.relativePath, f]))
    const nextSelected = selectedPaths.filter(p => freshByPath.get(p)?.selectable === true)
    setWorkspaceDir(freshDir)
    setScannedWorkspaceDir(freshDir)
    setScannedFiles(fresh.files)
    setSelectedPaths(nextSelected)
    if (!nextSelected.includes(guidelinesFile) && nextSelected[0]) {
      setGuidelinesFile(nextSelected[0])
    }
    invalidateReviewChecks()
  }

  const refreshWorkspaceAfterMismatch = async (workspaceToRefresh: string, expectedGen: number): Promise<void> => {
    try {
      const fresh = await actions.listWorkspaceFiles(workspaceToRefresh)
      if (scanGenRef.current !== expectedGen) return
      applyRefreshedScan(fresh)
    } catch {
      // Preserve the mismatch rejection message even if refreshing the preview fails.
    }
  }

  const handleSubmit = () => run(async () => {
    if (!previewBound || !scannedWorkspaceDir) {
      throw new Error(t('cloudReviewScanRequired'))
    }
    const submitGen = scanGenRef.current
    const reviewedInput = buildPreflightInput()
    const reviewedByPath = new Map(reviewedInput.reviewedFiles.map(f => [f.relativePath, f]))
    const fresh = await actions.listWorkspaceFiles(reviewedInput.workspaceDir)
    if (scanGenRef.current !== submitGen) return
    const freshDir = fresh.workspaceDir.trim()
    const freshByPath = new Map(fresh.files.map(f => [f.relativePath, f]))
    const changed = freshDir !== reviewedInput.workspaceDir
      || reviewedInput.selectedRelativePaths.some((relPath) => {
        const expected = reviewedByPath.get(relPath)
        const current = freshByPath.get(relPath)
        return !expected || !current || !current.selectable || current.bytes !== expected.bytes || current.sha256 !== expected.sha256
      })
    if (changed) {
      applyRefreshedScan(fresh)
      throw new Error(t('cloudReviewFilesChangedRescan'))
    }
    try {
      const res = await actions.submitPublicationRequest({
        ...reviewedInput,
        audienceScope,
        organizationWideConfirmed: audienceScope === 'organization_wide' ? orgWideConfirmed : false,
      })
      if (scanGenRef.current !== submitGen) return
      setSubmittedResult(res)
      onSubmitted(res)
    } catch (error) {
      if (isReviewedFilesMismatchError(error)) {
        await refreshWorkspaceAfterMismatch(reviewedInput.workspaceDir, submitGen)
        throw new Error(t('cloudReviewFilesChangedRescan'))
      }
      throw error
    }
  })

  const orgWideBlocked = audienceScope === 'organization_wide' && !orgWideConfirmed
  const canSubmit = Boolean(
    orgStatus?.connected
    && selectedCandidate
    && previewBound
    && projectCode.trim()
    && modelCredentialRef.trim()
    && !orgWideBlocked,
  )

  return (
    <div className={css.panel} data-testid="cloud-release-review-form">
      <h4>{t('cloudPreflightTitle')}</h4>

      <div className={css.fields}>
        <label className={css.full}>
          <span>{t('cloudCandidateLabel')}</span>
          <select
            value={selectedKey}
            onChange={(e) => { setSelectedKey(e.target.value); setPreflightResult(null); setLinuxValidation(null) }}
            disabled={busy || candidates.length === 0}
            data-testid="review-candidate-select"
          >
            {candidates.length === 0 && <option value="">{t('cloudCandidateEmpty')}</option>}
            {candidates.map(item => (
              <option key={`${item.kind}:${item.id}`} value={`${item.kind}:${item.id}`}>
                {`${item.kind === 'employee' ? t('cloudCandidateEmployee') : t('cloudCandidateTeam')} · ${item.name} #${item.revision}`}
              </option>
            ))}
          </select>
        </label>

        <label>
          <span>{t('cloudProjectCode')}</span>
          {projects.length > 0
            ? (
              <select
                value={projectCode}
                onChange={e => setProjectCode(e.target.value)}
                disabled={busy}
                data-testid="review-project-select"
              >
                {projects.length > 1 && <option value="">{t('choose')}</option>}
                {projects.map(proj => <option key={proj} value={proj}>{proj}</option>)}
              </select>
            )
            : <input value={projectCode} onChange={e => setProjectCode(e.target.value)} disabled={busy} />}
        </label>

        <label>
          <span>{t('cloudModelId')}</span>
          {modelRoutes.length > 0
            ? (
              <select
                value={selectedModelKey}
                onChange={e => setSelectedModelKey(e.target.value)}
                disabled={busy}
                data-testid="review-model-select"
              >
                {modelRoutes.length > 1 && <option value="">{t('choose')}</option>}
                {modelRoutes.map(r => (
                  <option key={`${r.provider}::${r.model}`} value={`${r.provider}::${r.model}`}>
                    {`${r.provider} / ${r.model}`}
                  </option>
                ))}
              </select>
            )
            : <input value={selectedModelKey} onChange={e => setSelectedModelKey(e.target.value)} disabled={busy} />}
        </label>

        <label>
          <span>{t('cloudModelCredentialRef')}</span>
          {credRefs.length > 0
            ? (
              <select
                value={modelCredentialRef}
                onChange={e => setModelCredentialRef(e.target.value)}
                disabled={busy}
                data-testid="review-credential-select"
              >
                {credRefs.length > 1 && <option value="">{t('choose')}</option>}
                {credRefs.map(ref => <option key={ref} value={ref}>{ref}</option>)}
              </select>
            )
            : <input value={modelCredentialRef} onChange={e => setModelCredentialRef(e.target.value)} disabled={busy} />}
        </label>

        <label className={css.full}>
          <span>{t('cloudWorkspaceDir')}</span>
          <div className={css.actions}>
            <input
              value={workspaceDir}
              onChange={e => handleWorkspaceDirChange(e.target.value)}
              disabled={busy}
              data-testid="review-workspace-input"
            />
            <button
              type="button"
              disabled={busy}
              onClick={() => void run(async () => {
                const picked = await actions.pickDirectory()
                if (picked) await scanWorkspace(picked)
              })}
            >
              {t('browse')}
            </button>
            <button
              type="button"
              disabled={busy || !workspaceDir.trim()}
              data-testid="review-scan-files-btn"
              onClick={() => void scanWorkspace(
                workspaceDir.trim(),
                orgStatus?.draft?.workspaceDir === workspaceDir.trim() ? orgStatus.draft.selectedRelativePaths : undefined,
              )}
            >
              {t('cloudReviewScanFiles')}
            </button>
          </div>
        </label>
      </div>

      {/* Real interactive workspace file picker + upload preview (replaces comma-separated raw text) */}
      <div className={css.field} data-testid="review-file-picker">
        <span>{t('cloudReviewFilePickerTitle')}</span>
        {!scanMatchesWorkspace && normalizedWorkspaceDir && (
          <div className={css.warningBox} role="note" data-testid="review-scan-required">
            <span>{t('cloudReviewScanRequired')}</span>
          </div>
        )}
        {scannedFiles.length === 0
          ? <small className={css.hint}>{t('cloudReviewFilePickerEmpty')}</small>
          : (
            <div className={css.fileList}>
              {scannedFiles.map(file => (
                <label
                  key={file.relativePath}
                  className={`${css.fileRow} ${file.selectable ? '' : css.fileDisabled}`}
                >
                  <span className={css.checkboxRow}>
                    <input
                      type="checkbox"
                      disabled={busy || !file.selectable}
                      checked={selectedPaths.includes(file.relativePath)}
                      onChange={() => toggleFile(file.relativePath)}
                    />
                    <span>{file.relativePath}</span>
                  </span>
                  <span className={css.monoMeta}>
                    {file.selectable
                      ? `${formatBytes(file.bytes)} · ${file.sha256?.slice(0, 12) ?? ''}`
                      : formatFileReason(file.reason, t)}
                  </span>
                </label>
              ))}
            </div>
          )}
      </div>

      {selectedFileRecords.length > 0 && (
        <div className={css.notice} data-testid="review-upload-preview">
          <span>
            {`${t('cloudReviewFilePreviewSummary')} ${selectedFileRecords.length} (${formatBytes(totalSelectedBytes)})`}
          </span>
          <label className={css.field}>
            <span>{t('cloudGuidelinesFile')}</span>
            <select value={guidelinesFile} onChange={e => setGuidelinesFile(e.target.value)} disabled={busy}>
              {selectedPaths.map(path => <option key={path} value={path}>{path}</option>)}
            </select>
          </label>
        </div>
      )}

      {/* Explicit local-only capability warnings (e.g. Cua desktop-operation) */}
      {localOnlyDeps.length > 0 && (
        <div className={css.warningBox} role="note" data-testid="review-local-only-warning">
          <strong>{`${t('cloudReviewLocalOnlyTitle')}: ${localOnlyDeps.join(', ')}`}</strong>
          <span>{t('cloudReviewLocalOnlyExplain')}</span>
          <label className={css.checkboxRow}>
            <input
              type="checkbox"
              checked={stripLocalOnly}
              onChange={e => setStripLocalOnly(e.target.checked)}
              disabled={busy}
            />
            <span>{t('cloudStripLocalOnly')}</span>
          </label>
        </div>
      )}

      {/* Narrowest default audience + explicit confirmation for organization_wide */}
      <div className={css.field} data-testid="review-audience-section">
        <span>{t('cloudReviewAudienceTitle')}</span>
        <select
          value={audienceScope}
          onChange={(e) => {
            const next = e.target.value as CloudAudienceScope
            setAudienceScope(next)
            if (next !== 'organization_wide') setOrgWideConfirmed(false)
          }}
          disabled={busy}
          data-testid="review-audience-select"
        >
          <option value="narrow">{t('cloudReviewAudienceNarrow')}</option>
          <option value="project_members">{t('cloudReviewAudienceProject')}</option>
          <option value="organization_wide">{t('cloudReviewAudienceOrgWide')}</option>
        </select>
        {audienceScope === 'organization_wide' && (
          <div className={css.warningBox} role="alert" data-testid="review-org-wide-warning">
            <span>{t('cloudReviewOrgWideWarning')}</span>
            <label className={css.checkboxRow}>
              <input
                type="checkbox"
                checked={orgWideConfirmed}
                onChange={e => setOrgWideConfirmed(e.target.checked)}
                disabled={busy}
                data-testid="review-org-wide-confirm"
              />
              <span>{t('cloudReviewOrgWideConfirm')}</span>
            </label>
          </div>
        )}
        <label className={css.checkboxRow}>
          <input
            type="checkbox"
            checked={groupReadable}
            onChange={e => setGroupReadable(e.target.checked)}
            disabled={busy}
          />
          <span>{t('cloudGroupReadable')}</span>
        </label>
      </div>

      <div className={css.actions}>
        <button
          type="button"
          disabled={busy || scanning || !selectedCandidate || !previewBound}
          onClick={() => void run(async () => {
            const gen = scanGenRef.current
            const reviewedInput = buildPreflightInput()
            try {
              const res = await actions.preflight(reviewedInput)
              if (scanGenRef.current !== gen) return
              setPreflightResult(res)
            } catch (error) {
              if (isReviewedFilesMismatchError(error)) {
                await refreshWorkspaceAfterMismatch(reviewedInput.workspaceDir, gen)
                throw new Error(t('cloudReviewFilesChangedRescan'))
              }
              throw error
            }
          })}
        >
          {t('cloudRunPreflight')}
        </button>
        <button
          type="button"
          disabled={busy || scanning || !orgStatus?.connected || !selectedCandidate || !previewBound}
          onClick={() => void run(async () => {
            const gen = scanGenRef.current
            const reviewedInput = buildPreflightInput()
            try {
              const res = await actions.validateOnServer(reviewedInput)
              if (scanGenRef.current !== gen) return
              setLinuxValidation(res.linuxValidation)
            } catch (error) {
              if (isReviewedFilesMismatchError(error)) {
                await refreshWorkspaceAfterMismatch(reviewedInput.workspaceDir, gen)
                throw new Error(t('cloudReviewFilesChangedRescan'))
              }
              throw error
            }
          })}
        >
          {t('cloudValidateLinux')}
        </button>
        <button
          type="button"
          disabled={busy || scanning || !canSubmit}
          data-testid="review-submit-request-btn"
          onClick={() => void handleSubmit()}
        >
          {t('cloudReviewSubmitRequest')}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            setSelectedPaths([])
            setPreflightResult(null)
            setLinuxValidation(null)
            setSubmittedResult(null)
            setErrorMsg(null)
          }}
        >
          {t('cloudReviewResetSelection')}
        </button>
      </div>

      {preflightResult && (
        <div className={css.notice} data-testid="review-preflight-result">
          <strong>{preflightResult.validation.ok ? t('cloudPreflightPassed') : t('cloudPreflightFailed')}</strong>
          <span className={css.monoMeta}>{`${t('cloudManifestDigest')}: ${preflightResult.validation.manifestDigest.slice(0, 16)}…`}</span>
          {preflightResult.validation.issues.length > 0 && (
            <ul className={css.issueList}>
              {preflightResult.validation.issues.map((issue, idx) => (
                <li key={`${issue.code}-${idx}`}>{`${issue.code}: ${issue.message}`}</li>
              ))}
            </ul>
          )}
        </div>
      )}

      {linuxValidation && (
        <div className={css.notice}>
          <strong>{linuxValidation.ok ? t('cloudLinuxValidationPassed') : t('cloudLinuxValidationFailed')}</strong>
        </div>
      )}

      {submittedResult && (
        <div className={css.notice} role="status" data-testid="review-submitted-result">
          <strong>{`${t('cloudReviewPostSubmitStatus')} ${submittedResult.request.requestId}`}</strong>
          <span className={css.monoMeta}>{`${submittedResult.request.candidateRevisionId} · ${submittedResult.request.manifestDigest.slice(0, 16)}…`}</span>
        </div>
      )}

      {errorMsg && <div className={css.notice} role="alert">{errorMsg}</div>}
    </div>
  )
}
