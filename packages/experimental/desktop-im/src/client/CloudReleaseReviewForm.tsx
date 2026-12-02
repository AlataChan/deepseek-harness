/**
 * Release review & submission form replacing raw comma-separated path inputs with
 * an interactive workspace file picker + upload preview, Linux inventory dropdowns
 * with automatic single-choice selection, explicit local-only capability warnings,
 * narrowest default audience, explicit organization-wide confirmation, and
 * Feishu-independent member publication request submission.
 *
 * @module @deepseek-ai/dsh-experimental-desktop-im/client/CloudReleaseReviewForm
 */

import { useEffect, useState } from 'react'
import type {
  CloudAudienceScope,
  CloudOrgConnectionSummary,
  CloudPreflightInput,
  CloudPreflightResult,
  CloudPublicationRequestSubmitInput,
  CloudPublicationRequestSubmitResult,
  CloudValidationReportClient,
  LinuxCapabilitiesSnapshot,
  PublishCandidate,
  WorkspaceReleaseFileCandidate,
  WorkspaceReleaseFileListResult,
} from '../cloud-publish-schema.ts'
import type { ImLocaleKey } from './locales.ts'
import css from './ImSettings.module.css'

type Translation = (key: ImLocaleKey) => string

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
  const [scannedFiles, setScannedFiles] = useState<readonly WorkspaceReleaseFileCandidate[]>([])
  const [selectedPaths, setSelectedPaths] = useState<readonly string[]>(orgStatus?.draft?.selectedRelativePaths ?? [])
  const [guidelinesFile, setGuidelinesFile] = useState('guidelines.md')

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

  const selectedCandidate = candidates.find(item => `${item.kind}:${item.id}` === selectedKey) ?? candidates[0] ?? null
  const localOnlyDeps = selectedCandidate
    ? Array.from(new Set(selectedCandidate.seats.flatMap(seat => seat.localOnlyDependencies)))
    : []

  const selectedFileRecords = scannedFiles.filter(f => f.selectable && selectedPaths.includes(f.relativePath))
  const totalSelectedBytes = selectedFileRecords.reduce((acc, f) => acc + f.bytes, 0)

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

  const scanWorkspace = (dir: string) => run(async () => {
    const res = await actions.listWorkspaceFiles(dir)
    setWorkspaceDir(res.workspaceDir)
    setScannedFiles(res.files)
    const selectablePaths = res.files.filter(f => f.selectable).map(f => f.relativePath)
    const nextSelected = selectablePaths.includes('guidelines.md')
      ? ['guidelines.md']
      : selectablePaths.slice(0, 1)
    setSelectedPaths(nextSelected)
    if (nextSelected[0]) setGuidelinesFile(nextSelected[0])
    setPreflightResult(null)
    setLinuxValidation(null)
    setSubmittedResult(null)
  })

  const toggleFile = (relativePath: string) => {
    setSelectedPaths((prev) => {
      const next = prev.includes(relativePath)
        ? prev.filter(p => p !== relativePath)
        : [...prev, relativePath]
      if (!next.includes(guidelinesFile) && next[0]) {
        setGuidelinesFile(next[0])
      }
      return next
    })
    setPreflightResult(null)
    setLinuxValidation(null)
  }

  const buildPreflightInput = (): CloudPreflightInput => {
    if (!selectedCandidate) throw new Error(t('cloudCandidateEmpty'))
    return {
      sourceKind: selectedCandidate.kind,
      sourceId: selectedCandidate.id,
      workspaceDir: workspaceDir.trim(),
      selectedRelativePaths: [...selectedPaths],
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

  const orgWideBlocked = audienceScope === 'organization_wide' && !orgWideConfirmed
  const canSubmit = Boolean(
    orgStatus?.connected
    && selectedCandidate
    && workspaceDir.trim()
    && selectedPaths.length > 0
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
              onChange={e => setWorkspaceDir(e.target.value)}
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
              onClick={() => void scanWorkspace(workspaceDir.trim())}
            >
              {t('cloudReviewScanFiles')}
            </button>
          </div>
        </label>
      </div>

      {/* Real interactive workspace file picker + upload preview (replaces comma-separated raw text) */}
      <div className={css.field} data-testid="review-file-picker">
        <span>{t('cloudReviewFilePickerTitle')}</span>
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
          disabled={busy || !selectedCandidate || !workspaceDir.trim() || selectedPaths.length === 0}
          onClick={() => void run(async () => {
            const res = await actions.preflight(buildPreflightInput())
            setPreflightResult(res)
          })}
        >
          {t('cloudRunPreflight')}
        </button>
        <button
          type="button"
          disabled={busy || !orgStatus?.connected || !selectedCandidate || !workspaceDir.trim() || selectedPaths.length === 0}
          onClick={() => void run(async () => {
            const res = await actions.validateOnServer(buildPreflightInput())
            setLinuxValidation(res.linuxValidation)
          })}
        >
          {t('cloudValidateLinux')}
        </button>
        <button
          type="button"
          disabled={busy || !canSubmit}
          data-testid="review-submit-request-btn"
          onClick={() => void run(async () => {
            const res = await actions.submitPublicationRequest({
              ...buildPreflightInput(),
              audienceScope,
              organizationWideConfirmed: audienceScope === 'organization_wide' ? orgWideConfirmed : false,
            })
            setSubmittedResult(res)
            onSubmitted(res)
          })}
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
