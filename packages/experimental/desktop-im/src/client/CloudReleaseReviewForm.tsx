/**
 * Release review & submission form replacing raw comma-separated path inputs with
 * an interactive workspace file picker + upload preview, Linux inventory dropdowns
 * with automatic single-choice selection, explicit local-only capability warnings,
 * narrowest default audience, explicit organization-wide confirmation, and
 * Feishu-independent member publication request submission.
 *
 * @module @deepseek-ai/dsh-experimental-desktop-im/client/CloudReleaseReviewForm
 */

import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import { useEffect, useRef, useState } from 'react'
import type {
  CloudAudienceScope,
  CloudCapabilityStatusClient,
  CloudOrgConnectionSummary,
  CloudPhaseCReadinessClient,
  CloudPhaseDReadinessClient,
  CloudPreflightInput,
  CloudPreflightResult,
  CloudPublicationRequestSubmitInput,
  CloudPublicationRequestSubmitResult,
  CloudReviewedFileEvidence,
  CloudSeatConnectorGrantsClient,
  CloudSeatWebGrantsClient,
  CloudValidationReportClient,
  LinuxCapabilitiesSnapshot,
  PublishCandidate,
  WorkspaceReleaseFileCandidate,
  WorkspaceReleaseFileListResult,
} from '../cloud-publish-schema.ts'
import type { SharedEmployeeActions } from './SharedEmployeeDirectory.tsx'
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
  getCapabilityStatus?(this: void, signal?: AbortSignal): Promise<CloudCapabilityStatusClient | null>
  getPhaseCReadiness?(this: void, signal?: AbortSignal): Promise<CloudPhaseCReadinessClient | null>
  getPhaseDReadiness?(this: void, signal?: AbortSignal): Promise<CloudPhaseDReadinessClient | null>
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
  capabilityStatus: injectedCapabilityStatus,
  phaseCReadiness: injectedPhaseCReadiness,
  phaseDReadiness: injectedPhaseDReadiness,
  actions,
  onSubmitted,
  publishDirect,
  employeeDetail = false,
  onConnect,
  t,
}: {
  candidates: readonly PublishCandidate[]
  capabilities: LinuxCapabilitiesSnapshot | null
  orgStatus: CloudOrgConnectionSummary | null
  capabilityStatus?: CloudCapabilityStatusClient | null | undefined
  phaseCReadiness?: CloudPhaseCReadinessClient | null | undefined
  phaseDReadiness?: CloudPhaseDReadinessClient | null | undefined
  actions: CloudReleaseReviewActions
  onSubmitted?: (result: CloudPublicationRequestSubmitResult) => void
  publishDirect?: SharedEmployeeActions['publish'] | undefined
  employeeDetail?: boolean
  onConnect?: () => void
  t: Translation
}) {
  const draft = employeeDetail ? null : orgStatus?.draft
  const initialDraftKey = draft
    ? `${draft.sourceKind === 'workflow' ? 'employee' : draft.sourceKind}:${draft.sourceId}`
    : ''
  const initialWorkflowKey = draft?.sourceKind === 'workflow' && draft.workflowTarget
    ? `${draft.workflowTarget.workflowId}@${draft.workflowTarget.workflowVersion}`
    : ''
  const [selectedKey, setSelectedKey] = useState(initialDraftKey)
  const [selectedWorkflowKey, setSelectedWorkflowKey] = useState(initialWorkflowKey)
  const [workspaceDir, setWorkspaceDir] = useState(draft?.workspaceDir ?? '')
  const [scannedWorkspaceDir, setScannedWorkspaceDir] = useState<string | null>(null)
  const [scannedFiles, setScannedFiles] = useState<readonly WorkspaceReleaseFileCandidate[]>([])
  const [selectedPaths, setSelectedPaths] = useState<readonly string[]>([])
  const [guidelinesFile, setGuidelinesFile] = useState('guidelines.md')
  const scanGenRef = useRef(0)
  const appliedDraftRef = useRef<string | null>(null)

  const inventory = capabilities ?? orgStatus?.capabilities
  const projects = (inventory?.authorizedProjects ?? []).filter(project =>
    orgStatus?.authorizedProjects.includes(project),
  )
  const modelRoutes = inventory?.availableModelRoutes ?? []
  const credRefs = inventory?.provisionedModelCredentialRefs ?? []
  const [chosenProject, setProjectCode] = useState('')
  const [chosenModel, setSelectedModelKey] = useState('')
  const [chosenCredential, setModelCredentialRef] = useState('')
  const projectCode = projects.length === 1 ? (projects[0] ?? '') : projects.includes(chosenProject) ? chosenProject : ''
  const resolvedRoute = modelRoutes.length === 1 ? modelRoutes[0] : modelRoutes.find(route =>
    `${route.provider}::${route.model}` === chosenModel,
  )
  const selectedModelKey = resolvedRoute ? `${resolvedRoute.provider}::${resolvedRoute.model}` : ''
  const modelCredentialRef = credRefs.length === 1 ? (credRefs[0] ?? '') : credRefs.includes(chosenCredential) ? chosenCredential : ''
  const [approvedRemoval, setApprovedRemoval] = useState('')
  const retrySubmission = useRef<{ intent: string; id: string } | null>(null)
  const [audienceScope, setAudienceScope] = useState<CloudAudienceScope>(draft?.audienceScope ?? 'narrow')
  const [orgWideConfirmed, setOrgWideConfirmed] = useState(false)
  const [groupReadable, setGroupReadable] = useState(false)
  const [groupReadablePaths, setGroupReadablePaths] = useState<readonly string[]>([])
  const [enableProjectMaterialTools, setEnableProjectMaterialTools] = useState(false)
  const [privateWebSearch, setPrivateWebSearch] = useState(false)
  const [privateWebFetch, setPrivateWebFetch] = useState(false)
  const [groupWebSearch, setGroupWebSearch] = useState(false)
  const [groupWebFetch, setGroupWebFetch] = useState(false)
  const [restorePrivateSearch, setRestorePrivateSearch] = useState(false)
  const [restorePrivateFetch, setRestorePrivateFetch] = useState(false)
  const [restoreGroupSearch, setRestoreGroupSearch] = useState(false)
  const [restoreGroupFetch, setRestoreGroupFetch] = useState(false)
  const [fetchedCapabilityStatus, setFetchedCapabilityStatus] = useState<CloudCapabilityStatusClient | null>(null)
  const [fetchedPhaseCReadiness, setFetchedPhaseCReadiness] = useState<CloudPhaseCReadinessClient | null>(null)
  const [fetchedPhaseDReadiness, setFetchedPhaseDReadiness] = useState<CloudPhaseDReadinessClient | null>(null)
  const [connectorGrantsByResource, setConnectorGrantsByResource] = useState<Record<string, {
    readonly privateRead: boolean
    readonly privateWrite: boolean
    readonly groupRead: boolean
    readonly groupWrite: boolean
    readonly restorePrivateRead: boolean
    readonly restorePrivateWrite: boolean
    readonly restoreGroupRead: boolean
    readonly restoreGroupWrite: boolean
  }>>({})
  const liveCapabilityStatus = injectedCapabilityStatus !== undefined ? injectedCapabilityStatus : fetchedCapabilityStatus
  const livePhaseCReadiness = injectedPhaseCReadiness !== undefined ? injectedPhaseCReadiness : fetchedPhaseCReadiness
  const livePhaseDReadiness = injectedPhaseDReadiness !== undefined ? injectedPhaseDReadiness : fetchedPhaseDReadiness
  const supportsManifestV4 = Boolean(inventory?.manifestVersions.includes(4))
  const supportsManifestV5 = Boolean(inventory?.manifestVersions.includes(5))
  useEffect(() => {
    if (selectedPaths.length === 0) {
      setGroupReadable(false)
      setGroupReadablePaths([])
    } else {
      setGroupReadablePaths(prev => prev.filter(p => selectedPaths.includes(p)))
    }
  }, [selectedPaths])
  useEffect(() => {
    if (injectedCapabilityStatus !== undefined || !orgStatus?.connected || !actions.getCapabilityStatus) return
    const controller = new AbortController()
    void actions.getCapabilityStatus(controller.signal)
      .then((next) => { if (!controller.signal.aborted) setFetchedCapabilityStatus(next) })
      .catch(() => { if (!controller.signal.aborted) setFetchedCapabilityStatus(null) })
    return () => { controller.abort() }
  }, [actions, injectedCapabilityStatus, orgStatus?.connected, orgStatus?.tenantId])
  useEffect(() => {
    if (injectedPhaseCReadiness !== undefined || !orgStatus?.connected || !supportsManifestV4 || !actions.getPhaseCReadiness) return
    const controller = new AbortController()
    void actions.getPhaseCReadiness(controller.signal)
      .then((next) => { if (!controller.signal.aborted) setFetchedPhaseCReadiness(next) })
      .catch(() => { if (!controller.signal.aborted) setFetchedPhaseCReadiness(null) })
    return () => { controller.abort() }
  }, [actions, injectedPhaseCReadiness, orgStatus?.connected, orgStatus?.tenantId, supportsManifestV4])
  useEffect(() => {
    if (injectedPhaseDReadiness !== undefined || !orgStatus?.connected || !supportsManifestV5 || !actions.getPhaseDReadiness) return
    const controller = new AbortController()
    void actions.getPhaseDReadiness(controller.signal)
      .then((next) => { if (!controller.signal.aborted) setFetchedPhaseDReadiness(next) })
      .catch(() => { if (!controller.signal.aborted) setFetchedPhaseDReadiness(null) })
    return () => { controller.abort() }
  }, [actions, injectedPhaseDReadiness, orgStatus?.connected, orgStatus?.tenantId, supportsManifestV5])

  const [preflightResult, setPreflightResult] = useState<CloudPreflightResult | null>(null)
  const [linuxValidation, setLinuxValidation] = useState<CloudValidationReportClient | null>(null)
  const [submittedResult, setSubmittedResult] = useState<CloudPublicationRequestSubmitResult | null>(null)
  const [published, setPublished] = useState(false)
  const [busy, setBusy] = useState(false)
  const [scanning, setScanning] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  useEffect(() => {
    if (!selectedKey && candidates[0]) {
      setSelectedKey(`${candidates[0].kind}:${candidates[0].id}`)
    }
  }, [candidates, selectedKey])

  // Apply persisted draft metadata when it arrives or changes, invalidating stale previews
  // until the draft's exact workspace directory is freshly scanned and verified.
  useEffect(() => {
    if (!draft) return
    const draftStamp = `${draft.sourceKind}:${draft.sourceId}:${draft.workflowTarget?.workflowId ?? ''}@${draft.workflowTarget?.workflowVersion ?? ''}:${draft.workspaceDir ?? ''}:${draft.savedAt}`
    if (appliedDraftRef.current === draftStamp) return
    appliedDraftRef.current = draftStamp
    scanGenRef.current += 1
    setSelectedKey(`${draft.sourceKind === 'workflow' ? 'employee' : draft.sourceKind}:${draft.sourceId}`)
    setSelectedWorkflowKey(
      draft.sourceKind === 'workflow' && draft.workflowTarget
        ? `${draft.workflowTarget.workflowId}@${draft.workflowTarget.workflowVersion}`
        : '',
    )
    if (draft.audienceScope) {
      setAudienceScope(draft.audienceScope)
    }
    setOrgWideConfirmed(false)
    setApprovedRemoval('')
    setGroupReadable(false)
    setWorkspaceDir(draft.workspaceDir ?? '')
    setScannedWorkspaceDir(null)
    setScannedFiles([])
    setSelectedPaths([])
    setPreflightResult(null)
    setLinuxValidation(null)
    setSubmittedResult(null)
    setPublished(false)
  }, [draft])

  const selectedCandidate = candidates.find(item => `${item.kind}:${item.id}` === selectedKey) ?? null
  const localOnlyDeps = selectedCandidate
    ? Array.from(new Set(selectedCandidate.seats.flatMap(seat => seat.localOnlyDependencies)))
    : []

  const removalKey = JSON.stringify([selectedKey, selectedCandidate?.revision, localOnlyDeps])
  const stripLocalOnly = localOnlyDeps.length > 0 && approvedRemoval === removalKey
  const normalizedWorkspaceDir = workspaceDir.trim()
  const scanMatchesWorkspace = Boolean(
    normalizedWorkspaceDir && scannedWorkspaceDir && scannedWorkspaceDir === normalizedWorkspaceDir,
  )
  const selectedPathSet = new Set(selectedPaths)
  const selectedFileRecords = scanMatchesWorkspace
    ? scannedFiles.filter(f => f.selectable && selectedPathSet.has(f.relativePath))
    : []
  const totalSelectedBytes = selectedFileRecords.reduce((acc, f) => acc + f.bytes, 0)
  const previewBound = !normalizedWorkspaceDir || (
    scanMatchesWorkspace
    && selectedPathSet.size === selectedPaths.length
    && selectedFileRecords.length === selectedPaths.length
    && selectedFileRecords.every(f => f.selectable && typeof f.sha256 === 'string' && f.sha256.length === 64)
  )

  const invalidateReviewChecks = () => {
    setPreflightResult(null)
    setLinuxValidation(null)
    setSubmittedResult(null)
    setPublished(false)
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
      setSelectedPaths(preferredValid)
      if (preferredValid[0]) setGuidelinesFile(preferredValid[0])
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
    if (!previewBound) throw new Error(t('cloudReviewScanRequired'))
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

  const resetWebGrantState = () => {
    setPrivateWebSearch(false)
    setPrivateWebFetch(false)
    setGroupWebSearch(false)
    setGroupWebFetch(false)
    setRestorePrivateSearch(false)
    setRestorePrivateFetch(false)
    setRestoreGroupSearch(false)
    setRestoreGroupFetch(false)
    setConnectorGrantsByResource({})
  }

  const supportsManifestV3 = Boolean(inventory?.manifestVersions.includes(3))
  const webReadiness = liveCapabilityStatus?.webReadiness ?? null
  const isSingleEmployeeReview = !employeeDetail && selectedCandidate?.kind === 'employee'
  const workflowsQualified = supportsManifestV4 && Boolean(livePhaseCReadiness?.workflows.qualified)
  const supportedWorkflows = workflowsQualified ? (livePhaseCReadiness?.workflows.supportedWorkflows ?? []) : []
  const selectedWorkflow = isSingleEmployeeReview
    ? (supportedWorkflows.find(w => `${w.workflowId}@${w.workflowVersion}` === selectedWorkflowKey) ?? null)
    : null
  const requestedWorkflowUnsupported = isSingleEmployeeReview && selectedWorkflowKey !== '' && selectedWorkflow === null
  const searchReady = supportsManifestV3 && selectedWorkflow === null && Boolean(webReadiness?.search.ready)
  const fetchReady = supportsManifestV3 && selectedWorkflow === null && Boolean(webReadiness?.fetch.ready)
  const groupWebSupported = supportsManifestV3 && selectedWorkflow === null && Boolean(webReadiness?.groupWebGrantsSupported)
  const employeeDisables = !employeeDetail && selectedCandidate?.kind === 'employee'
    ? (liveCapabilityStatus?.disabledCapabilities ?? []).filter(item => item.employeeId === selectedCandidate.id)
    : []
  const isDisabledFor = (cap: 'web_search' | 'web_fetch', aud: 'private' | 'group') =>
    employeeDisables.some(item => item.capability === cap && item.audience === aud)
  const hasAnyWebGrant = isSingleEmployeeReview && selectedWorkflow === null
    && (privateWebSearch || privateWebFetch || groupWebSearch || groupWebFetch)

  const projectConnectorResources = isSingleEmployeeReview && selectedWorkflow === null && supportsManifestV5
    ? (livePhaseDReadiness?.resources ?? []).filter(
      res => res.status === 'active' && (projectCode.trim() === '' || res.projectCode === projectCode.trim()),
    )
    : []
  const connectorDisables = !employeeDetail && selectedCandidate?.kind === 'employee'
    ? (livePhaseDReadiness?.disabledCapabilities ?? []).filter(item => item.employeeId === selectedCandidate.id)
    : []
  const isConnectorDisabledFor = (resourceId: string, op: 'read_record' | 'update_field', aud: 'private' | 'group') =>
    connectorDisables.some(item => item.resourceId === resourceId && item.operation === op && item.audience === aud)
  const connectorGrantFor = (resourceId: string) => connectorGrantsByResource[resourceId] ?? {
    privateRead: false,
    privateWrite: false,
    groupRead: false,
    groupWrite: false,
    restorePrivateRead: false,
    restorePrivateWrite: false,
    restoreGroupRead: false,
    restoreGroupWrite: false,
  }
  const updateConnectorGrant = (
    resourceId: string,
    patch: Partial<{
      readonly privateRead: boolean
      readonly privateWrite: boolean
      readonly groupRead: boolean
      readonly groupWrite: boolean
      readonly restorePrivateRead: boolean
      readonly restorePrivateWrite: boolean
      readonly restoreGroupRead: boolean
      readonly restoreGroupWrite: boolean
    }>,
  ) => {
    setConnectorGrantsByResource(prev => ({
      ...prev,
      [resourceId]: {
        ...(prev[resourceId] ?? {
          privateRead: false,
          privateWrite: false,
          groupRead: false,
          groupWrite: false,
          restorePrivateRead: false,
          restorePrivateWrite: false,
          restoreGroupRead: false,
          restoreGroupWrite: false,
        }),
        ...patch,
      },
    }))
  }
  const buildConnectorGrantsPayload = (): CloudSeatConnectorGrantsClient | undefined => {
    if (!isSingleEmployeeReview || selectedWorkflow !== null || !supportsManifestV5) return undefined
    const privResources: CloudSeatConnectorGrantsClient['private']['resources'] = []
    const groupResources: CloudSeatConnectorGrantsClient['group']['resources'] = []
    const restorePriv: CloudSeatConnectorGrantsClient['private']['resources'] = []
    const restoreGroup: CloudSeatConnectorGrantsClient['group']['resources'] = []
    for (const res of projectConnectorResources) {
      const state = connectorGrantFor(res.resourceId)
      if (state.privateRead || state.privateWrite) {
        privResources.push({
          resourceId: res.resourceId,
          connectorKind: 'feishu_base',
          readRecord: state.privateRead,
          updateField: state.privateWrite,
        })
        if ((state.privateRead && state.restorePrivateRead) || (state.privateWrite && state.restorePrivateWrite)) {
          restorePriv.push({
            resourceId: res.resourceId,
            connectorKind: 'feishu_base',
            readRecord: state.privateRead && state.restorePrivateRead,
            updateField: state.privateWrite && state.restorePrivateWrite,
          })
        }
      }
      if (state.groupRead || state.groupWrite) {
        groupResources.push({
          resourceId: res.resourceId,
          connectorKind: 'feishu_base',
          readRecord: state.groupRead,
          updateField: state.groupWrite,
        })
        if ((state.groupRead && state.restoreGroupRead) || (state.groupWrite && state.restoreGroupWrite)) {
          restoreGroup.push({
            resourceId: res.resourceId,
            connectorKind: 'feishu_base',
            readRecord: state.groupRead && state.restoreGroupRead,
            updateField: state.groupWrite && state.restoreGroupWrite,
          })
        }
      }
    }
    if (privResources.length === 0 && groupResources.length === 0) return undefined
    return {
      private: { resources: privResources },
      group: { resources: groupResources },
      ...(restorePriv.length > 0 || restoreGroup.length > 0
        ? {
          restore: {
            ...(restorePriv.length > 0 ? { private: { resources: restorePriv } } : {}),
            ...(restoreGroup.length > 0 ? { group: { resources: restoreGroup } } : {}),
          },
        }
        : {}),
    }
  }
  const hasAnyConnectorGrant = buildConnectorGrantsPayload() !== undefined

  const buildWebGrantsPayload = (): CloudSeatWebGrantsClient | undefined => {
    if (!hasAnyWebGrant) return undefined
    const hasPrivateRestore = (privateWebSearch && restorePrivateSearch) || (privateWebFetch && restorePrivateFetch)
    const hasGroupRestore = (groupWebSearch && restoreGroupSearch) || (groupWebFetch && restoreGroupFetch)
    return {
      private: { search: privateWebSearch, fetch: privateWebFetch },
      group: { search: groupWebSearch, fetch: groupWebFetch },
      ...(hasPrivateRestore || hasGroupRestore
        ? {
          restore: {
            ...(hasPrivateRestore
              ? { private: { search: privateWebSearch && restorePrivateSearch, fetch: privateWebFetch && restorePrivateFetch } }
              : {}),
            ...(hasGroupRestore
              ? { group: { search: groupWebSearch && restoreGroupSearch, fetch: groupWebFetch && restoreGroupFetch } }
              : {}),
          },
        }
        : {}),
    }
  }

  const buildPreflightInput = (direct: boolean): CloudPreflightInput & { reviewedFiles: CloudReviewedFileEvidence[] } => {
    if (!selectedCandidate) throw new Error(t('cloudCandidateEmpty'))
    if (!previewBound) throw new Error(t('cloudReviewScanRequired'))
    if (!resolvedRoute) throw new Error(t('cloudReviewMissingInventory'))
    const shareFiles = !direct && selectedPaths.length > 0 && groupReadable
    const effectiveGroupReadablePaths = shareFiles
      ? (groupReadablePaths.length > 0 ? groupReadablePaths.filter(p => selectedPaths.includes(p)) : [...selectedPaths])
      : []
    const reviewedFiles = buildReviewedFiles()
    const isWorkflowRelease = !direct && selectedWorkflow !== null
    const webGrants = direct || isWorkflowRelease ? undefined : buildWebGrantsPayload()
    const connectorGrants = direct || isWorkflowRelease ? undefined : buildConnectorGrantsPayload()
    const supportsProjectMaterialTools = Boolean(
      inventory?.installedTools.includes('project_material_search')
      && inventory.installedTools.includes('save_task_deliverable'),
    )
    return {
      sourceKind: isWorkflowRelease ? 'workflow' : selectedCandidate.kind,
      sourceId: selectedCandidate.id,
      ...(isWorkflowRelease
        ? { workflowTarget: { workflowId: selectedWorkflow.workflowId, workflowVersion: selectedWorkflow.workflowVersion } }
        : {}),
      workspaceDir: selectedPaths.length ? normalizedWorkspaceDir : '',
      selectedRelativePaths: [...selectedPaths],
      reviewedFiles,
      ...(shareFiles ? { groupReadablePaths: effectiveGroupReadablePaths } : {}),
      guidelinesFile: selectedPaths.length ? guidelinesFile : '',
      projectCode: projectCode.trim(),
      defaultModelRoute: resolvedRoute,
      seatOverrides: Object.fromEntries(selectedCandidate.seats.map((seat) => {
        const authoredRoute = selectedCandidate.kind === 'standing_team' && modelRoutes.find(route =>
          route.provider === seat.modelRoute?.provider && route.model === seat.modelRoute.model,
        )
        return [seat.seatId, { modelRoute: authoredRoute || resolvedRoute }]
      })),
      defaultModelCredentialRef: modelCredentialRef.trim(),
      stripLocalOnlyCapabilities: stripLocalOnly,
      ...(webGrants !== undefined ? { webGrants } : {}),
      ...(connectorGrants !== undefined ? { connectorGrants } : {}),
      ...(!direct && supportsProjectMaterialTools && enableProjectMaterialTools ? { enableProjectMaterialTools: true } : {}),
      desiredAudience: {
        dmMode: 'verified_grant_only',
        groupReadable: shareFiles,
        groupDeliveryPolicy: shareFiles ? 'group_notice_and_dm' : 'dm_only',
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

  const handleSubmit = (direct: boolean) => run(async () => {
    invalidateReviewChecks()
    const submitGen = scanGenRef.current
    const reviewedInput = buildPreflightInput(direct)
    if (reviewedInput.reviewedFiles.length > 0) {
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
    }
    try {
      const local = await actions.preflight(reviewedInput)
      if (scanGenRef.current !== submitGen) return
      setPreflightResult(local)
      if (!local.validation.ok) return
      if (local.manifest.target.sourceRevision !== selectedCandidate?.revision) throw new Error(t('cloudReviewCandidateChanged'))
      const remote = await actions.validateOnServer(reviewedInput)
      if (scanGenRef.current !== submitGen) return
      setLinuxValidation(remote.desktopPreflight.ok ? remote.linuxValidation : remote.desktopPreflight)
      if (!remote.desktopPreflight.ok || !remote.linuxValidation.ok) return
      const digest = local.validation.manifestDigest
      if (remote.desktopPreflight.manifestDigest !== digest || remote.linuxValidation.manifestDigest !== digest) {
        throw new Error(t('cloudReviewCandidateChanged'))
      }
      if (direct && publishDirect) {
        await publishDirect({ ...reviewedInput, expectedManifestDigest: digest, audienceScope: 'organization_wide', organizationWideConfirmed: true })
        if (scanGenRef.current === submitGen) setPublished(true)
        return
      }
      const intent = JSON.stringify([orgStatus?.tenantId, orgStatus?.memberId, digest, audienceScope])
      if (retrySubmission.current?.intent !== intent) retrySubmission.current = { intent, id: randomUUID() }
      const res = await actions.submitPublicationRequest({
        ...reviewedInput,
        submissionRequestId: retrySubmission.current.id,
        reusePending: true,
        expectedManifestDigest: digest,
        audienceScope,
        organizationWideConfirmed: audienceScope === 'organization_wide' ? orgWideConfirmed : false,
      })
      if (scanGenRef.current !== submitGen) return
      setSubmittedResult(res)
      onSubmitted?.(res)
    } catch (error) {
      if (isReviewedFilesMismatchError(error)) {
        if (!reviewedInput.workspaceDir) throw new Error(t('cloudReviewCandidateChanged'))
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
    && !requestedWorkflowUnsupported
    && previewBound
    && resolvedRoute && (localOnlyDeps.length === 0 || stripLocalOnly)
    && projectCode.trim()
    && modelCredentialRef.trim(),
  )

  return (
    <div className={css.panel} data-testid="cloud-release-review-form" onChangeCapture={invalidateReviewChecks}>
      {!employeeDetail && <h4>{t('cloudReviewTitle')}</h4>}
      {!orgStatus?.connected && <div className={css.notice}>
        <span>{t('cloudReviewConnectFirst')}</span>
        {onConnect && <button type="button" onClick={onConnect}>{t('cloudTabConnectOrg')}</button>}
      </div>}

      <div className={css.fields}>
        {!employeeDetail && <label className={css.full}>
          <span>{t('cloudCandidateLabel')}</span>
          <select
            value={selectedKey}
            onChange={(e) => {
              setSelectedKey(e.target.value)
              setSelectedWorkflowKey('')
              setApprovedRemoval('')
              setOrgWideConfirmed(false)
              resetWebGrantState()
              invalidateReviewChecks()
            }}
            disabled={busy || candidates.length === 0}
            data-testid="review-candidate-select"
          >
            {selectedKey && !selectedCandidate && candidates.length > 0 && <option value={selectedKey}>{t('cloudCandidateEmpty')}</option>}
            {candidates.length === 0 && <option value="">{t('cloudCandidateEmpty')}</option>}
            {candidates.map(item => (
              <option key={`${item.kind}:${item.id}`} value={`${item.kind}:${item.id}`}>
                {`${item.kind === 'employee' ? t('cloudCandidateEmployee') : t('cloudCandidateTeam')} · ${item.name} #${item.revision}`}
              </option>
            ))}
          </select>
        </label>}

        {projects.length > 1 && (
          <label>
            <span>{t('cloudProjectCode')}</span>
            <select
              value={projectCode}
              onChange={(e) => { setProjectCode(e.target.value) }}
              disabled={busy}
              data-testid="review-project-select"
            >
              <option value="">{t('choose')}</option>
              {projects.map(proj => <option key={proj} value={proj}>{proj}</option>)}
            </select>
          </label>
        )}

        {modelRoutes.length > 1 && (
          <label>
            <span>{t(selectedCandidate?.kind === 'standing_team' ? 'cloudReviewTeamFallback' : 'cloudModelId')}</span>
            <select
              value={selectedModelKey}
              onChange={(e) => { setSelectedModelKey(e.target.value) }}
              disabled={busy}
              data-testid="review-model-select"
            >
              <option value="">{t('choose')}</option>
              {modelRoutes.map(r => (
                <option key={`${r.provider}::${r.model}`} value={`${r.provider}::${r.model}`}>
                  {`${r.provider} / ${r.model}`}
                </option>
              ))}
            </select>
          </label>
        )}

        {credRefs.length > 1 && (
          <label>
            <span>{t('cloudModelCredentialRef')}</span>
            <select
              value={modelCredentialRef}
              onChange={(e) => { setModelCredentialRef(e.target.value) }}
              disabled={busy}
              data-testid="review-credential-select"
            >
              <option value="">{t('choose')}</option>
              {credRefs.map(ref => <option key={ref} value={ref}>{ref}</option>)}
            </select>
          </label>
        )}

        {orgStatus?.connected && (!projects.length || !modelRoutes.length || !credRefs.length) && (
          <div className={css.warningBox} role="alert">{t('cloudReviewMissingInventory')}</div>
        )}
      </div>

      {publishDirect && selectedCandidate?.kind === 'employee' && <p className={css.hint}>{t('sharedTextOnly')}</p>}
      {!employeeDetail && selectedPaths.length === 0 && <div className={css.hint}>
        <span>{t('cloudReviewNoLocalFiles')}</span>
        {inventory?.manifestVersions.includes(1) && !inventory.manifestVersions.includes(2) && <span> {t('cloudReviewPrivateInstructions')}</span>}
      </div>}
      <details className={css.attachments} data-testid="review-attachments" open={draft?.workspaceDir ? true : undefined}>
        <summary>{t('cloudReviewAttachmentFolder')}</summary>
        <div className={css.fields}>
          <label className={css.full}>
            <span>{t('cloudWorkspaceDir')}</span>
            <div className={css.actions}>
              <input
                value={workspaceDir}
                onChange={(e) => { handleWorkspaceDirChange(e.target.value) }}
                disabled={busy}
                data-testid="review-workspace-input"
              />
              <button
                type="button"
                disabled={busy}
                data-testid="review-pick-folder"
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
                  draft?.workspaceDir === workspaceDir.trim() ? draft.selectedRelativePaths : undefined,
                )}
              >
                {t('cloudReviewScanFiles')}
              </button>
            </div>
          </label>
        </div>

        <div className={css.field} data-testid="review-file-picker">
          <span>{t('cloudReviewFilePickerTitle')}</span>
          {!scanMatchesWorkspace && normalizedWorkspaceDir && (
            <div className={css.warningBox} role="note" data-testid="review-scan-required">
              <span>{t('cloudReviewScanRequired')}</span>
            </div>
          )}
          {scannedFiles.length > 0 && (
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
                      onChange={() => { toggleFile(file.relativePath) }}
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
              <select value={guidelinesFile} onChange={(e) => { setGuidelinesFile(e.target.value) }} disabled={busy}>
                {selectedPaths.map(path => <option key={path} value={path}>{path}</option>)}
              </select>
            </label>
          </div>
        )}

      </details>

      {localOnlyDeps.length > 0 && (
        <div className={css.warningBox} role="note" data-testid="review-local-only-warning">
          <strong>{`${t('cloudReviewLocalOnlyTitle')}: ${localOnlyDeps.join(', ')}`}</strong>
          <span>{t('cloudReviewLocalOnlyExplain')}</span>
          <label className={css.checkboxRow}>
            <input
              type="checkbox"
              checked={stripLocalOnly}
              onChange={(e) => { setApprovedRemoval(e.target.checked ? removalKey : '') }}
              disabled={busy}
            />
            <span>{t('cloudStripLocalOnly')}</span>
          </label>
        </div>
      )}

      {isSingleEmployeeReview && (
        <div className={css.manualSection} data-testid="review-workflow-section">
          <h4>{t('cloudReviewWorkflowSectionTitle')}</h4>
          <p className={css.hint}>{t('cloudReviewWorkflowSectionHint')}</p>
          {!supportsManifestV4 ? (
            <div className={css.warningBox} role="note" data-testid="review-workflow-unsupported-server">
              <span>{t('cloudReviewWorkflowUnsupportedServer')}</span>
            </div>
          ) : !workflowsQualified || supportedWorkflows.length === 0 ? (
            <p className={css.hint} data-testid="review-workflow-unqualified-server">
              {t('cloudReviewWorkflowUnqualifiedServer')}
            </p>
          ) : (
            <label className={css.field}>
              <span>{t('cloudReviewWorkflowSelectLabel')}</span>
              <select
                value={selectedWorkflowKey}
                disabled={busy}
                data-testid="review-workflow-select"
                onChange={(e) => {
                  const next = e.target.value
                  setSelectedWorkflowKey(next)
                  if (next !== '') resetWebGrantState()
                  invalidateReviewChecks()
                }}
              >
                <option value="">{t('cloudReviewWorkflowNoneOption')}</option>
                {requestedWorkflowUnsupported && (
                  <option value={selectedWorkflowKey} disabled>{selectedWorkflowKey}</option>
                )}
                {supportedWorkflows.map((wf) => {
                  const wfKey = `${wf.workflowId}@${wf.workflowVersion}`
                  return (
                    <option key={wfKey} value={wfKey}>
                      {`${wf.title} (${wfKey})`}
                    </option>
                  )
                })}
              </select>
              {requestedWorkflowUnsupported && (
                <div className={css.warningBox} role="note" data-testid="review-workflow-unqualified-server">
                  <span>{t('cloudReviewWorkflowUnqualifiedServer')}</span>
                </div>
              )}
            </label>
          )}
        </div>
      )}

      {isSingleEmployeeReview && (
        <div className={css.manualSection} data-testid="review-web-capabilities-section">
          <h4>{t('cloudReviewWebSectionTitle')}</h4>
          <p className={css.hint}>{t('cloudReviewWebSectionHint')}</p>
          {!supportsManifestV3 && (
            <div className={css.warningBox} role="note" data-testid="review-web-unsupported-server">
              <span>{t('cloudReviewWebUnsupportedServer')}</span>
            </div>
          )}
          <div className={css.fields}>
            <label className={css.checkboxRow}>
              <input
                type="checkbox"
                checked={privateWebSearch}
                disabled={busy || !searchReady}
                data-testid="review-web-private-search"
                onChange={(e) => {
                  setPrivateWebSearch(e.target.checked)
                  if (!e.target.checked) setRestorePrivateSearch(false)
                }}
              />
              <span>{t('cloudReviewWebPrivateSearch')}</span>
            </label>
            <label className={css.checkboxRow}>
              <input
                type="checkbox"
                checked={privateWebFetch}
                disabled={busy || !fetchReady}
                data-testid="review-web-private-fetch"
                onChange={(e) => {
                  setPrivateWebFetch(e.target.checked)
                  if (!e.target.checked) setRestorePrivateFetch(false)
                }}
              />
              <span>{t('cloudReviewWebPrivateFetch')}</span>
            </label>
          </div>
          {supportsManifestV3 && !searchReady && (
            <p className={css.hint} data-testid="review-web-search-unavailable">{t('cloudReviewWebUnavailableSearch')}</p>
          )}
          {supportsManifestV3 && !fetchReady && (
            <p className={css.hint} data-testid="review-web-fetch-unavailable">{t('cloudReviewWebUnavailableFetch')}</p>
          )}
          {privateWebSearch && isDisabledFor('web_search', 'private') && (
            <label className={css.checkboxRow}>
              <input
                type="checkbox"
                checked={restorePrivateSearch}
                disabled={busy}
                data-testid="review-web-restore-private-search"
                onChange={(e) => { setRestorePrivateSearch(e.target.checked) }}
              />
              <span>{t('cloudReviewWebRestoreSearchPrivate')}</span>
            </label>
          )}
          {privateWebFetch && isDisabledFor('web_fetch', 'private') && (
            <label className={css.checkboxRow}>
              <input
                type="checkbox"
                checked={restorePrivateFetch}
                disabled={busy}
                data-testid="review-web-restore-private-fetch"
                onChange={(e) => { setRestorePrivateFetch(e.target.checked) }}
              />
              <span>{t('cloudReviewWebRestoreFetchPrivate')}</span>
            </label>
          )}
          {groupWebSupported && (
            <div className={css.field} data-testid="review-web-group-section">
              <span>{t('cloudReviewWebGroupSection')}</span>
              <label className={css.checkboxRow}>
                <input
                  type="checkbox"
                  checked={groupWebSearch}
                  disabled={busy || !searchReady}
                  data-testid="review-web-group-search"
                  onChange={(e) => {
                    setGroupWebSearch(e.target.checked)
                    if (!e.target.checked) setRestoreGroupSearch(false)
                  }}
                />
                <span>{t('cloudReviewWebGroupSearch')}</span>
              </label>
              <label className={css.checkboxRow}>
                <input
                  type="checkbox"
                  checked={groupWebFetch}
                  disabled={busy || !fetchReady}
                  data-testid="review-web-group-fetch"
                  onChange={(e) => {
                    setGroupWebFetch(e.target.checked)
                    if (!e.target.checked) setRestoreGroupFetch(false)
                  }}
                />
                <span>{t('cloudReviewWebGroupFetch')}</span>
              </label>
              {groupWebSearch && isDisabledFor('web_search', 'group') && (
                <label className={css.checkboxRow}>
                  <input
                    type="checkbox"
                    checked={restoreGroupSearch}
                    disabled={busy}
                    data-testid="review-web-restore-group-search"
                    onChange={(e) => { setRestoreGroupSearch(e.target.checked) }}
                  />
                  <span>{t('cloudReviewWebRestoreSearchGroup')}</span>
                </label>
              )}
              {groupWebFetch && isDisabledFor('web_fetch', 'group') && (
                <label className={css.checkboxRow}>
                  <input
                    type="checkbox"
                    checked={restoreGroupFetch}
                    disabled={busy}
                    data-testid="review-web-restore-group-fetch"
                    onChange={(e) => { setRestoreGroupFetch(e.target.checked) }}
                  />
                  <span>{t('cloudReviewWebRestoreFetchGroup')}</span>
                </label>
              )}
            </div>
          )}
        </div>
      )}

      {isSingleEmployeeReview && selectedWorkflow === null && (
        <div className={css.manualSection} data-testid="review-connectors-section">
          <h4>{t('cloudReviewConnectorsHeading')}</h4>
          <p className={css.hint}>{t('cloudReviewConnectorsHint')}</p>
          {!supportsManifestV5 ? (
            <div className={css.warningBox} role="note" data-testid="review-connectors-unsupported-server">
              <span>{t('cloudReviewConnectorsUnsupportedServer')}</span>
            </div>
          ) : projectConnectorResources.length === 0 ? (
            <p className={css.hint} data-testid="review-connectors-none-enrolled">
              {t('cloudReviewConnectorsNoneEnrolled')}
            </p>
          ) : (
            <div className={css.fields} data-testid="review-connectors-list">
              {projectConnectorResources.map((res) => {
                const state = connectorGrantFor(res.resourceId)
                return (
                  <div key={res.resourceId} className={css.panel} data-testid={`review-connector-${res.resourceId}`}>
                    <strong>{`${res.label} (${res.resourceId})`}</strong>
                    <div className={css.fields}>
                      <label className={css.checkboxRow}>
                        <input
                          type="checkbox"
                          checked={state.privateRead}
                          disabled={busy || !res.readEnabled}
                          data-testid={`review-connector-${res.resourceId}-private-read`}
                          onChange={(e) => {
                            updateConnectorGrant(res.resourceId, {
                              privateRead: e.target.checked,
                              ...(!e.target.checked ? { restorePrivateRead: false } : {}),
                            })
                          }}
                        />
                        <span>{t('cloudReviewConnectorRead')}</span>
                      </label>
                      <label className={css.checkboxRow}>
                        <input
                          type="checkbox"
                          checked={state.privateWrite}
                          disabled={busy || !res.writeEnabled}
                          data-testid={`review-connector-${res.resourceId}-private-write`}
                          onChange={(e) => {
                            updateConnectorGrant(res.resourceId, {
                              privateWrite: e.target.checked,
                              ...(!e.target.checked ? { restorePrivateWrite: false } : {}),
                            })
                          }}
                        />
                        <span>{t('cloudReviewConnectorWrite')}</span>
                      </label>
                      {state.privateRead && isConnectorDisabledFor(res.resourceId, 'read_record', 'private') && (
                        <label className={css.checkboxRow}>
                          <input
                            type="checkbox"
                            checked={state.restorePrivateRead}
                            disabled={busy}
                            data-testid={`review-connector-${res.resourceId}-restore-private-read`}
                            onChange={(e) => { updateConnectorGrant(res.resourceId, { restorePrivateRead: e.target.checked }) }}
                          />
                          <span>{t('cloudReviewConnectorRestoreRead')}</span>
                        </label>
                      )}
                      {state.privateWrite && isConnectorDisabledFor(res.resourceId, 'update_field', 'private') && (
                        <label className={css.checkboxRow}>
                          <input
                            type="checkbox"
                            checked={state.restorePrivateWrite}
                            disabled={busy}
                            data-testid={`review-connector-${res.resourceId}-restore-private-write`}
                            onChange={(e) => { updateConnectorGrant(res.resourceId, { restorePrivateWrite: e.target.checked }) }}
                          />
                          <span>{t('cloudReviewConnectorRestoreWrite')}</span>
                        </label>
                      )}
                      <label className={css.checkboxRow}>
                        <input
                          type="checkbox"
                          checked={state.groupRead}
                          disabled={busy || !res.readEnabled}
                          data-testid={`review-connector-${res.resourceId}-group-read`}
                          onChange={(e) => {
                            updateConnectorGrant(res.resourceId, {
                              groupRead: e.target.checked,
                              ...(!e.target.checked ? { restoreGroupRead: false } : {}),
                            })
                          }}
                        />
                        <span>{t('cloudReviewConnectorGroupRead')}</span>
                      </label>
                      <label className={css.checkboxRow}>
                        <input
                          type="checkbox"
                          checked={state.groupWrite}
                          disabled={busy || !res.writeEnabled}
                          data-testid={`review-connector-${res.resourceId}-group-write`}
                          onChange={(e) => {
                            updateConnectorGrant(res.resourceId, {
                              groupWrite: e.target.checked,
                              ...(!e.target.checked ? { restoreGroupWrite: false } : {}),
                            })
                          }}
                        />
                        <span>{t('cloudReviewConnectorGroupWrite')}</span>
                      </label>
                      {state.groupRead && isConnectorDisabledFor(res.resourceId, 'read_record', 'group') && (
                        <label className={css.checkboxRow}>
                          <input
                            type="checkbox"
                            checked={state.restoreGroupRead}
                            disabled={busy}
                            data-testid={`review-connector-${res.resourceId}-restore-group-read`}
                            onChange={(e) => { updateConnectorGrant(res.resourceId, { restoreGroupRead: e.target.checked }) }}
                          />
                          <span>{t('cloudReviewConnectorRestoreRead')}</span>
                        </label>
                      )}
                      {state.groupWrite && isConnectorDisabledFor(res.resourceId, 'update_field', 'group') && (
                        <label className={css.checkboxRow}>
                          <input
                            type="checkbox"
                            checked={state.restoreGroupWrite}
                            disabled={busy}
                            data-testid={`review-connector-${res.resourceId}-restore-group-write`}
                            onChange={(e) => { updateConnectorGrant(res.resourceId, { restoreGroupWrite: e.target.checked }) }}
                          />
                          <span>{t('cloudReviewConnectorRestoreWrite')}</span>
                        </label>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      )}

      {!employeeDetail && <div className={css.field} data-testid="review-audience-section">
        <label htmlFor="cloud-release-audience">{t('cloudReviewAudienceTitle')}</label>
        <select id="cloud-release-audience"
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
                onChange={(e) => { setOrgWideConfirmed(e.target.checked) }}
                disabled={busy}
                data-testid="review-org-wide-confirm"
              />
              <span>{t('cloudReviewOrgWideConfirm')}</span>
            </label>
          </div>
        )}
        {selectedPaths.length > 0 ? (
          <>
            <label className={css.checkboxRow}>
              <input
                type="checkbox"
                checked={groupReadable}
                data-testid="review-group-readable-toggle"
                onChange={(e) => {
                  const next = e.target.checked
                  setGroupReadable(next)
                  setGroupReadablePaths(next ? [...selectedPaths] : [])
                }}
                disabled={busy}
              />
              <span>{t('cloudGroupReadable')}</span>
            </label>
            {groupReadable && (
              <div className={css.fields} data-testid="review-group-readable-files">
                <p className={css.hint}>{t('cloudReviewGroupReadableFilesHint')}</p>
                {selectedPaths.map(relPath => (
                  <label key={relPath} className={css.checkboxRow}>
                    <input
                      type="checkbox"
                      checked={groupReadablePaths.includes(relPath)}
                      disabled={busy}
                      data-testid={`review-group-readable-file-${relPath}`}
                      onChange={(e) => {
                        setGroupReadablePaths(prev => (
                          e.target.checked
                            ? Array.from(new Set([...prev, relPath]))
                            : prev.filter(item => item !== relPath)
                        ))
                      }}
                    />
                    <span>{relPath}</span>
                  </label>
                ))}
              </div>
            )}
          </>
        ) : <p className={css.hint}>{t('cloudGroupFilesHint')}</p>}
        {Boolean(
          inventory?.installedTools.includes('project_material_search')
          && inventory.installedTools.includes('save_task_deliverable'),
        ) && (
          <label className={css.checkboxRow}>
            <input
              type="checkbox"
              checked={enableProjectMaterialTools}
              disabled={busy}
              data-testid="review-project-material-tools-toggle"
              onChange={(e) => { setEnableProjectMaterialTools(e.target.checked) }}
            />
            <span>{t('cloudReviewProjectMaterialTools')}</span>
          </label>
        )}
      </div>}
      {publishDirect && selectedCandidate?.kind === 'employee' && selectedPaths.length > 0 &&
        <p className={css.hint}>{t('sharedFileNotice')}</p>}
      {publishDirect && selectedCandidate?.kind === 'employee' && hasAnyWebGrant && (
        <div className={css.warningBox} role="note" data-testid="review-web-direct-blocked">
          <span>{t('cloudReviewWebDirectBlocked')}</span>
        </div>
      )}
      {publishDirect && selectedCandidate?.kind === 'employee' && (selectedWorkflow !== null || requestedWorkflowUnsupported) && (
        <div className={css.warningBox} role="note" data-testid="review-workflow-direct-blocked">
          <span>{t('cloudReviewWorkflowDirectBlocked')}</span>
        </div>
      )}
      {publishDirect && selectedCandidate?.kind === 'employee' && hasAnyConnectorGrant && (
        <div className={css.warningBox} role="note" data-testid="review-connector-direct-blocked">
          <span>{t('cloudReviewConnectorDirectBlocked')}</span>
        </div>
      )}
      <div className={css.actions}>
        {publishDirect && selectedCandidate?.kind === 'employee' && <button
          type="button"
          data-testid="review-publish-everyone"
          disabled={
            busy || scanning || !canSubmit || published
            || hasAnyWebGrant || hasAnyConnectorGrant || selectedWorkflow !== null || requestedWorkflowUnsupported
          }
          onClick={() => void handleSubmit(true)}
        >
          {t('sharedPublish')}
        </button>}
        {!employeeDetail && <button
          type="button"
          disabled={busy || scanning || !canSubmit || orgWideBlocked || submittedResult !== null}
          data-testid="review-submit-request-btn"
          onClick={() => void handleSubmit(false)}
        >
          {t('cloudReviewSubmitRequest')}
        </button>}
      </div>

      {preflightResult && !preflightResult.validation.ok && (
        <div className={css.notice} data-testid="review-preflight-result">
          <strong>{t('cloudPreflightFailed')}</strong>
          {preflightResult.validation.issues.length > 0 && (
            <ul className={css.issueList}>
              {preflightResult.validation.issues.map((issue, idx) => (
                <li key={`${issue.code}-${idx}`}>{issue.message} {issue.remediation}</li>
              ))}
            </ul>
          )}
        </div>
      )}

      {linuxValidation && !linuxValidation.ok && (
        <div className={css.notice}>
          <strong>{t('cloudLinuxValidationFailed')}</strong>
          {linuxValidation.issues.length > 0 && <ul className={css.issueList}>
            {linuxValidation.issues.map((issue, idx) => <li key={idx}>{issue.message} {issue.remediation}</li>)}
          </ul>}
        </div>
      )}

      {published && <div className={css.notice} role="status">{t('sharedPublished')}</div>}
      {submittedResult && (
        <div className={css.notice} role="status" data-testid="review-submitted-result">
          <strong>{`${t('cloudReviewPostSubmitStatus')} ${submittedResult.request.requestId}`}</strong>
        </div>
      )}

      {errorMsg && <div className={css.notice} role="alert">{errorMsg}</div>}
    </div>
  )
}
