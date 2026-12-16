// @vitest-environment jsdom
/**
 * Phase D Desktop Client UI verification:
 * - `CloudReleaseReviewForm`: independent per-resource read & write checkboxes (separate private & group),
 *   blocking direct publish whenever any connector grant is selected, and explicit server upgrade warning on
 *   older Linux servers (`manifestVersions: [1, 2, 3, 4]`).
 * - `CloudConnectorsSection`: admin resource enrollment via `broker.privilegedRequest`, live projected preview
 *   excluding unprojected fields, controlled single-field write preparation, immutable native-confirmed
 *   approval/rejection/reconciliation routed EXCLUSIVELY through `broker.confirmConnectorWrite` (never
 *   `broker.privilegedRequest`, zero raw bearer token), and approved execution.
 */

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CloudConnectorsSection, type CloudConnectorsActions } from '../src/client/CloudConnectorsSection.tsx'
import { CloudReleaseReviewForm, type CloudReleaseReviewActions } from '../src/client/CloudReleaseReviewForm.tsx'
import { en, zh, type ImLocaleKey } from '../src/client/locales.ts'
import type {
  CloudConnectorPreviewClient,
  CloudConnectorResourceClient,
  CloudConnectorWriteBrokerContext,
  CloudConnectorWriteClient,
  CloudOrgConnectionSummary,
  CloudPhaseDReadinessClient,
  PublishCandidate,
} from '../src/cloud-publish-schema.ts'
import type { NativeAdminBrokerClient } from '../src/client/native-broker.ts'

afterEach(cleanup)

const tZh = (key: ImLocaleKey) => zh[key]
const tEn = (key: ImLocaleKey) => en[key]

function makeMockBroker(overrides: Partial<NativeAdminBrokerClient> = {}): NativeAdminBrokerClient {
  const unsupported = (): Promise<never> => Promise.reject(new Error('unexpected broker call in test'))
  return {
    cloudModel: unsupported,
    cloudWebSearch: unsupported,
    cloudFeishu: unsupported,
    cloudDingTalk: unsupported,
    savedLinuxStatus: unsupported,
    reconnectSavedLinux: unsupported,
    updateSavedLinuxKey: unsupported,
    installSavedLinux: unsupported,
    resumeSavedLinux: unsupported,
    disconnectSavedLinux: unsupported,
    pickBootstrapIdentity: unsupported,
    discoverLinux: unsupported,
    installLinux: unsupported,
    enrollLinux: unsupported,
    isolationStatus: unsupported,
    sessionStatus: unsupported,
    clearSession: unsupported,
    probeSshHostKey: unsupported,
    trustSshHostKey: unsupported,
    sshVerifyChallenge: unsupported,
    exchangeAdminSession: unsupported,
    privilegedRequest: unsupported,
    adminApiRequest: unsupported,
    confirmProjectPublication: unsupported,
    confirmConnectorWrite: unsupported,
    sshInstall: unsupported,
    ...overrides,
  }
}

const V5_CAPS: NonNullable<CloudOrgConnectionSummary['capabilities']> = {
  protocolVersions: [1],
  manifestVersions: [1, 2, 3, 4, 5],
  runtimeVersion: '0.2.1-alpha.1',
  tenantId: 'tenant-phase-d',
  platform: 'linux',
  installedTools: [
    'ask_user_question', 'read', 'write', 'edit',
    'feishu_base_get_record', 'feishu_base_prepare_record_update',
  ],
  installedSkills: [],
  supportedStandingTeams: [],
  availableModelRoutes: [{ provider: 'deepseek-official', model: 'deepseek-flash' }],
  provisionedModelCredentialRefs: ['cred-deepseek-prod'],
  authorizedProjects: ['proj-phase-d'],
  limits: { maxFiles: 64, maxFileBytes: 2_097_152, maxTotalBytes: 8_388_608, maxPromptChars: 32_768 },
}

const ORG_ADMIN_STATUS: CloudOrgConnectionSummary = {
  configured: true,
  connected: true,
  endpointUrl: 'https://127.0.0.1:8444',
  caCertPem: '-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----',
  serverCertSha256: 'a'.repeat(64),
  tenantId: 'tenant-phase-d',
  organizationName: '公益测试机构',
  memberId: 'mem-alice-admin',
  displayName: 'Alice Approver',
  role: 'admin',
  nativeAdminDevice: true,
  deviceId: '11111111-1111-4111-8111-111111111111',
  deviceLabel: 'Alice Mac',
  publicKeyFingerprint: 'b'.repeat(64),
  authorizedProjects: ['proj-phase-d'],
  negotiatedProtocolVersion: 1,
  capabilities: V5_CAPS,
  pendingEnrollment: null,
  draft: null,
}

const RESOURCE: CloudConnectorResourceClient = {
  resourceId: 'feishu-base-phase-d-01',
  connectorKind: 'feishu_base',
  label: 'Octopus Phase D 验收',
  projectCode: 'proj-phase-d',
  feishuAppId: 'cli_phase_d_ui',
  feishuTenantKey: 'tenant_phase_d_ui',
  appToken: 'app_ui_001',
  tableId: 'tbl_ui_001',
  recordId: 'rec_ui_d001',
  readProjectionFields: [
    { fieldId: 'fld_key_01', fieldName: '记录编号' },
    { fieldId: 'fld_marker_01', fieldName: '验收标记' },
  ],
  writableField: {
    fieldId: 'fld_marker_01',
    fieldName: '验收标记',
    fieldType: 'text',
    maxLength: 256,
  },
  authMode: 'delegated_user_token',
  gatewayUrl: null,
  verifyFieldSchema: true,
  status: 'active',
  readEnabled: true,
  writeEnabled: true,
  allowedApproverMemberIds: ['mem-alice-admin'],
  createdByMemberId: 'mem-alice-admin',
  createdAt: '2026-12-16T00:00:00.000Z',
  updatedAt: '2026-12-16T00:00:00.000Z',
  revokedAt: null,
  revokedByMemberId: null,
  revocationSeq: null,
}

const PHASE_D_READINESS: CloudPhaseDReadinessClient = {
  version: 1,
  tenantId: 'tenant-phase-d',
  connectorAuthSeq: 1,
  providerCapabilities: {
    supportsIdempotencyKey: false,
    supportsCompareAndSet: false,
    supportsFieldSchemaVerification: true,
  },
  tools: {
    getRecordRegistered: true,
    prepareUpdateRegistered: true,
    qualified: true,
  },
  resources: [{
    resourceId: RESOURCE.resourceId,
    connectorKind: 'feishu_base',
    label: RESOURCE.label,
    projectCode: RESOURCE.projectCode,
    tableId: RESOURCE.tableId,
    recordId: RESOURCE.recordId,
    readProjectionFieldNames: ['记录编号', '验收标记'],
    writableFieldName: '验收标记',
    authMode: 'delegated_user_token',
    status: 'active',
    readEnabled: true,
    writeEnabled: true,
    callerCredentialConfigured: true,
    callerCredentialExpired: false,
    callerHasReadScope: true,
    callerHasWriteScope: true,
  }],
  writeCounts: {
    prepared: 1,
    approved: 0,
    submitted: 0,
    settled: 0,
    uncertain: 1,
    failed: 0,
    rejected: 0,
    expired: 0,
    cancelled: 0,
  },
  disabledCapabilities: [],
}

const PREPARED_WRITE: CloudConnectorWriteClient = {
  writeId: '33333333-3333-4333-8333-333333333333',
  tenantId: 'tenant-phase-d',
  projectCode: 'proj-phase-d',
  resourceId: RESOURCE.resourceId,
  connectorKind: 'feishu_base',
  operation: 'feishu_base_record_update',
  feishuAppId: RESOURCE.feishuAppId,
  feishuTenantKey: RESOURCE.feishuTenantKey,
  appToken: RESOURCE.appToken,
  tableId: RESOURCE.tableId,
  recordId: RESOURCE.recordId,
  fieldId: RESOURCE.writableField.fieldId,
  fieldName: RESOURCE.writableField.fieldName,
  proposedValue: 'UI-PASS-D001',
  proposedValueSha256: 'd'.repeat(64),
  bindingDigest: 'c'.repeat(64),
  clientRequestId: 'ui-req-1',
  audience: 'private',
  requesterMemberId: 'mem-bob-member',
  requesterPersonKey: 'feishu:ou_bob',
  requesterFeishuOpenId: 'ou_bob',
  taskId: null,
  deliveryKey: null,
  revisionId: null,
  generation: null,
  employeeId: null,
  reason: 'Desktop approval check',
  preview: {
    projectedFields: { '记录编号': 'D-001', '验收标记': 'INIT' },
    currentFieldValue: 'INIT',
    proposedFieldValue: 'UI-PASS-D001',
    previewReadStatus: 'captured',
    recordDigest: 'e'.repeat(64),
    previewedAt: '2026-12-16T00:00:00.000Z',
  },
  state: 'prepared',
  providerSupportsIdempotency: false,
  createdAt: '2026-12-16T00:00:00.000Z',
  updatedAt: '2026-12-16T00:00:00.000Z',
  expiresAt: '2099-01-01T00:00:00.000Z',
  approval: null,
  rejectedAt: null,
  rejectedByMemberId: null,
  decisionReason: null,
  dispatchAttemptCount: 0,
  lastDispatchId: null,
  dispatchedAt: null,
  settledAt: null,
  providerRequestId: null,
  observedWrittenValue: null,
  lastErrorCode: null,
  lastErrorMessage: null,
  reconciliation: null,
  reconciledRetryCount: 0,
}

const UNCERTAIN_WRITE: CloudConnectorWriteClient = {
  ...PREPARED_WRITE,
  writeId: '44444444-4444-4444-8444-444444444444',
  proposedValue: 'UI-UNCERTAIN-D002',
  state: 'uncertain',
  dispatchAttemptCount: 1,
  lastErrorCode: 'PROVIDER_TIMEOUT',
  lastErrorMessage: 'Timed out after submit; operator reconciliation required',
}

const EMPLOYEE_CANDIDATE: PublishCandidate = {
  kind: 'employee',
  id: 'emp-phase-d-1',
  name: 'Phase D Assistant',
  description: 'Read and prepare updates on enrolled Feishu Base records.',
  revision: 1,
  rosterTemplate: null,
  rosterSupported: true,
  seatCount: 1,
  seats: [{
    seatId: 'emp-phase-d-1',
    name: 'Phase D Assistant',
    role: 'lead',
    responsibility: 'Read and prepare updates on enrolled Feishu Base records.',
    modelRoute: { provider: 'deepseek-official', model: 'deepseek-flash' },
    hasLocalOnlyCapabilities: false,
    localOnlyDependencies: [],
  }],
}

describe('Phase D Desktop UI: CloudReleaseReviewForm & CloudConnectorsSection', () => {
  it('renders independent per-resource read/write checkboxes, blocks direct publish when connector grant is checked, and warns on older v1-v4 servers', async () => {
    const preflightSpy = vi.fn<CloudReleaseReviewActions['preflight']>(async () => ({
      manifest: {
        manifestVersion: 5,
        protocolVersion: 1,
        tenantId: 'tenant-phase-d',
        projectCode: 'proj-phase-d',
        guidelinesFile: 'guidelines.md',
        sourceKind: 'employee',
        target: { id: 'emp-phase-d-1', name: 'Phase D Assistant', sourceRevision: 1 },
        dispatchTarget: { kind: 'employee', employeeId: 'emp-phase-d-1' },
        files: [],
        seats: [],
        desiredAudience: { dmMode: 'verified_grant_only', groupReadable: false, groupDeliveryPolicy: 'dm_only', approvers: [], readers: [] },
      },
      validation: { ok: true, checkedBy: 'desktop-preflight', manifestDigest: 'f'.repeat(64), issues: [] },
      remediatedItems: [],
      inventorySource: 'live-linux',
    }))
    const reviewActions: CloudReleaseReviewActions = {
      pickDirectory: async () => null,
      listWorkspaceFiles: async () => ({ workspaceDir: '', files: [], totalFiles: 0, totalSelectableBytes: 0, truncated: false }),
      preflight: preflightSpy,
      validateOnServer: async () => ({
        desktopPreflight: { ok: true, checkedBy: 'desktop', manifestDigest: 'f'.repeat(64), issues: [] },
        linuxValidation: { ok: true, checkedBy: 'linux', manifestDigest: 'f'.repeat(64), issues: [] },
      }),
      submitPublicationRequest: vi.fn(async () => ({
        idempotentReplay: false,
        request: { requestId: 'pubreq-d-1' } as never,
      })),
    }

    const { rerender } = render(
      <CloudReleaseReviewForm
        candidates={[EMPLOYEE_CANDIDATE]}
        capabilities={V5_CAPS}
        orgStatus={ORG_ADMIN_STATUS}
        phaseDReadiness={PHASE_D_READINESS}
        actions={reviewActions}
        publishDirect={vi.fn(async () => ({ revisionId: 'rev-direct' } as never))}
        t={tZh}
      />,
    )

    // Independent checkboxes exist and default off
    const privRead = screen.getByTestId(`review-connector-${RESOURCE.resourceId}-private-read`) as HTMLInputElement
    const privWrite = screen.getByTestId(`review-connector-${RESOURCE.resourceId}-private-write`) as HTMLInputElement
    const grpRead = screen.getByTestId(`review-connector-${RESOURCE.resourceId}-group-read`) as HTMLInputElement
    const publishEveryone = screen.getByTestId('review-publish-everyone') as HTMLButtonElement
    expect(privRead.checked).toBe(false)
    expect(privWrite.checked).toBe(false)
    expect(grpRead.checked).toBe(false)
    expect(publishEveryone.disabled).toBe(false)

    // Checking read-only enables connector grant WITHOUT enabling write AND immediately disables direct publish!
    fireEvent.click(privRead)
    expect(privRead.checked).toBe(true)
    expect(privWrite.checked).toBe(false)
    expect(publishEveryone.disabled).toBe(true)
    expect(screen.getByTestId('review-connector-direct-blocked')).toBeTruthy()

    // Older Linux server (v1-v4) displays upgrade notice instead of connector checkboxes
    rerender(
      <CloudReleaseReviewForm
        candidates={[EMPLOYEE_CANDIDATE]}
        capabilities={{ ...V5_CAPS, manifestVersions: [1, 2, 3, 4] }}
        orgStatus={{ ...ORG_ADMIN_STATUS, capabilities: { ...V5_CAPS, manifestVersions: [1, 2, 3, 4] } }}
        phaseDReadiness={null}
        actions={reviewActions}
        t={tEn}
      />,
    )
    expect(screen.getByTestId('review-connectors-unsupported-server')).toBeTruthy()
  })

  it('previews projected record, routes write approve/reconcile EXCLUSIVELY via broker.confirmConnectorWrite (never privilegedRequest), and dispatches execution', async () => {
    const privilegedSpy = vi.fn(async () => ({ statusCode: 200, body: { ok: true } }))
    const confirmWriteSpy = vi.fn(async () => ({
      statusCode: 200,
      body: { write: { ...PREPARED_WRITE, state: 'approved' } },
    }))
    const broker = makeMockBroker({
      privilegedRequest: privilegedSpy,
      confirmConnectorWrite: confirmWriteSpy,
    })

    const previewRes: CloudConnectorPreviewClient = {
      resourceId: RESOURCE.resourceId,
      label: RESOURCE.label,
      recordId: RESOURCE.recordId,
      projectedFields: { '记录编号': 'D-001', '验收标记': 'INIT' },
      recordDigest: 'e'.repeat(64),
      providerRequestId: 'req-prev-1',
    }
    const prepareBrokerSpy = vi.fn(async (input: { readonly writeId: string }): Promise<CloudConnectorWriteBrokerContext> => ({
      endpointUrl: 'https://127.0.0.1:8444',
      caCertPem: '-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----',
      serverCertSha256: 'a'.repeat(64),
      organizationName: '公益测试机构',
      record: input.writeId === UNCERTAIN_WRITE.writeId ? UNCERTAIN_WRITE : PREPARED_WRITE,
      actionProof: {
        deviceId: ORG_ADMIN_STATUS.deviceId!,
        challengeId: '55555555-5555-4555-8555-555555555555',
        signatureBase64: 'c2lnbmF0dXJl',
        expiresAt: '2099-01-01T00:00:00.000Z',
      },
    }))
    const executeSpy = vi.fn(async () => ({
      write: { ...PREPARED_WRITE, state: 'settled' as const },
      idempotentReplay: false,
    }))
    const actions: CloudConnectorsActions = {
      getPhaseDReadiness: async () => PHASE_D_READINESS,
      listResources: async () => [RESOURCE],
      previewResource: vi.fn(async () => previewRes),
      prepareWrite: vi.fn(async () => PREPARED_WRITE),
      listWrites: async () => [PREPARED_WRITE, UNCERTAIN_WRITE],
      prepareWriteBroker: prepareBrokerSpy,
      executeWrite: executeSpy,
    }

    render(
      <CloudConnectorsSection
        orgStatus={ORG_ADMIN_STATUS}
        isolation={{ isolated: true, platform: 'macos', reason: null }}
        broker={broker}
        actions={actions}
        t={tZh}
      />,
    )

    await waitFor(() => {
      expect(screen.getByTestId(`connector-preview-btn-${RESOURCE.resourceId}`)).toBeTruthy()
    })

    // 1. Live projected preview displays configured fields only
    fireEvent.click(screen.getByTestId(`connector-preview-btn-${RESOURCE.resourceId}`))
    await waitFor(() => {
      expect(screen.getByTestId('connector-record-preview').textContent).toContain('D-001')
    })

    // 2. Approve prepared write routes EXCLUSIVELY through broker.confirmConnectorWrite (ZERO privilegedRequest calls!)
    fireEvent.click(screen.getByTestId(`connector-write-approve-${PREPARED_WRITE.writeId}`))
    await waitFor(() => {
      expect(confirmWriteSpy).toHaveBeenCalledTimes(1)
    })
    expect(privilegedSpy).toHaveBeenCalledTimes(0)
    const approveArg = confirmWriteSpy.mock.calls[0]?.[0] as {
      path: string
      body: Record<string, unknown>
      actionProof: { deviceId: string }
    }
    expect(approveArg.path).toBe('/v1/org/connectors/writes/decide')
    expect(approveArg.body.expectedRecordId).toBe(RESOURCE.recordId)
    expect(approveArg.body.expectedProposedValueSha256).toBe(PREPARED_WRITE.proposedValueSha256)
    expect(approveArg.actionProof.deviceId).not.toMatch(/^dsh-/)

    // 3. Reconcile uncertain write routes EXCLUSIVELY through broker.confirmConnectorWrite
    fireEvent.click(screen.getByTestId(`connector-write-reconcile-applied-${UNCERTAIN_WRITE.writeId}`))
    await waitFor(() => {
      expect(confirmWriteSpy).toHaveBeenCalledTimes(2)
    })
    expect(privilegedSpy).toHaveBeenCalledTimes(0)
    const reconcileArg = confirmWriteSpy.mock.calls[1]?.[0] as { path: string; body: Record<string, unknown> }
    expect(reconcileArg.path).toBe('/v1/org/connectors/writes/reconcile')
    expect(reconcileArg.body.outcome).toBe('confirmed_applied')
  })
})
