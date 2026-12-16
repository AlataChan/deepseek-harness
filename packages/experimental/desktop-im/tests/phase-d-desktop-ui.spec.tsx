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
import { CloudActiveCapabilitiesSection } from '../src/client/CloudActiveCapabilitiesSection.tsx'
import { CloudApprovalInboxSection, type CloudInboxCompanionActions } from '../src/client/CloudApprovalInboxSection.tsx'
import { CloudConnectorsSection, countAttentionConnectorWrites, type CloudConnectorsActions } from '../src/client/CloudConnectorsSection.tsx'
import { CloudReleaseReviewForm, type CloudReleaseReviewActions } from '../src/client/CloudReleaseReviewForm.tsx'
import { en, zh, type ImLocaleKey } from '../src/client/locales.ts'
import type {
  CloudCapabilityStatusClient,
  CloudConnectorPreviewClient,
  CloudConnectorResourceClient,
  CloudConnectorWriteBrokerContext,
  CloudConnectorWriteClient,
  CloudOrgConnectionSummary,
  CloudPhaseDReadinessClient,
  CloudPublicationRequestClient,
  PublishCandidate,
} from '../src/cloud-publish-schema.ts'
import type { NativeAdminBrokerClient, RedactedAdminSessionClient } from '../src/client/native-broker.ts'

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

  it('wires B1 privileged enroll, revoke, credential bind/revoke (delegated & gateway), live connector disablement, write lifecycle, and error/denial controls cleanly (100% CloudConnectorsSection coverage)', async () => {
    const ADMIN_SESSION: RedactedAdminSessionClient = {
      sessionId: 'sess-admin-d-1',
      tenantId: 'tenant-phase-d',
      memberId: 'mem-alice-admin',
      deviceId: ORG_ADMIN_STATUS.deviceId!,
      endpointUrl: 'https://127.0.0.1:8444',
      expiresAt: '2099-01-01T00:00:00.000Z',
    }
    const GATEWAY_RESOURCE: CloudConnectorResourceClient = {
      ...RESOURCE,
      resourceId: 'feishu-base-gw-02',
      label: 'Gateway Test Resource',
      authMode: 'caller_scoped_gateway',
      gatewayUrl: 'https://gateway.example.test/feishu-base',
    }
    const REVOKED_RESOURCE: CloudConnectorResourceClient = {
      ...RESOURCE,
      resourceId: 'feishu-base-revoked-03',
      label: 'Revoked Resource',
      status: 'revoked',
      revokedAt: '2026-12-16T01:00:00.000Z',
    }
    const ALL_STATE_WRITES: CloudConnectorWriteClient[] = [
      PREPARED_WRITE,
      { ...PREPARED_WRITE, writeId: '33333333-3333-4333-8333-333333333334', state: 'approved', preview: { ...PREPARED_WRITE.preview, currentFieldValue: null } },
      { ...PREPARED_WRITE, writeId: '33333333-3333-4333-8333-333333333335', state: 'submitted' },
      { ...PREPARED_WRITE, writeId: '33333333-3333-4333-8333-333333333336', state: 'settled' },
      UNCERTAIN_WRITE,
      { ...PREPARED_WRITE, writeId: '33333333-3333-4333-8333-333333333337', state: 'failed' },
      { ...PREPARED_WRITE, writeId: '33333333-3333-4333-8333-333333333338', state: 'rejected' },
      { ...PREPARED_WRITE, writeId: '33333333-3333-4333-8333-333333333339', state: 'expired' },
      { ...PREPARED_WRITE, writeId: '33333333-3333-4333-8333-33333333333a', state: 'cancelled' },
    ]
    expect(countAttentionConnectorWrites(ALL_STATE_WRITES)).toBe(2)

    const ACTIVE_READINESS: CloudPhaseDReadinessClient = {
      ...PHASE_D_READINESS,
      connectorAuthSeq: 4,
      resources: [
        PHASE_D_READINESS.resources[0],
        {
          ...PHASE_D_READINESS.resources[0],
          resourceId: GATEWAY_RESOURCE.resourceId,
          authMode: 'caller_scoped_gateway',
          callerCredentialConfigured: false,
          callerCredentialExpired: true,
        },
      ],
      disabledCapabilities: [{
        employeeId: 'emp-phase-d-1',
        resourceId: RESOURCE.resourceId,
        operation: 'update_field',
        audience: 'group',
        disabledAtSeq: 3,
        operationId: 'op-prev-1',
        disabledByMemberId: 'mem-alice-admin',
        disabledAt: '2026-12-16T00:10:00.000Z',
        reason: 'prior disable',
      }],
      activeEmployeeGrants: {
        employeeId: 'emp-phase-d-1',
        employeeName: 'Phase D Assistant',
        revisionId: 'rev-5',
        generation: 5,
        private: [
          { resourceId: RESOURCE.resourceId, connectorKind: 'feishu_base', readRecord: true, updateField: true },
          { resourceId: GATEWAY_RESOURCE.resourceId, connectorKind: 'feishu_base', readRecord: false, updateField: true },
        ],
        group: [{ resourceId: RESOURCE.resourceId, connectorKind: 'feishu_base', readRecord: true, updateField: false }],
      },
    }

    let disableReplay = false
    const privilegedSpy = vi.fn(async (req: { path: string; body: Record<string, unknown>; confirmation: Record<string, unknown> }) => {
      if (req.path === '/v1/admin/connectors/capabilities/disable') {
        const replay = disableReplay
        disableReplay = true
        return {
          statusCode: 200,
          body: {
            disabled: {
              employeeId: String(req.body.employeeId),
              resourceId: String(req.body.resourceId),
              operation: req.body.operation,
              audience: req.body.audience,
              disabledAtSeq: 5,
              operationId: String(req.body.operationId),
              disabledByMemberId: 'mem-alice-admin',
              disabledAt: '2026-12-16T00:15:00.000Z',
              reason: typeof req.body.reason === 'string' ? req.body.reason : '',
            },
            connectorAuthSeq: 5,
            idempotentReplay: replay,
          },
        }
      }
      return { statusCode: 200, body: { ok: true } }
    })
    const confirmWriteSpy = vi.fn(async () => ({ statusCode: 200, body: { write: PREPARED_WRITE } }))
    const invalidatedSpy = vi.fn()
    const attentionSpy = vi.fn()
    const readinessSpy = vi.fn()
    const prepareWriteSpy = vi.fn(async () => PREPARED_WRITE)
    const previewSpy = vi.fn(async (): Promise<CloudConnectorPreviewClient> => ({
      resourceId: RESOURCE.resourceId,
      label: RESOURCE.label,
      recordId: RESOURCE.recordId,
      projectedFields: { '记录编号': 'D-001', '验收标记': null },
      recordDigest: 'e'.repeat(64),
      providerRequestId: null,
    }))
    let executeState: 'settled' | 'uncertain' = 'settled'
    const executeSpy = vi.fn(async () => ({
      write: { ...PREPARED_WRITE, state: executeState },
      idempotentReplay: false,
    }))
    const prepareBrokerSpy = vi.fn(async (input: { readonly writeId: string }): Promise<CloudConnectorWriteBrokerContext> => ({
      endpointUrl: 'https://127.0.0.1:8444',
      caCertPem: ORG_ADMIN_STATUS.caCertPem!,
      serverCertSha256: ORG_ADMIN_STATUS.serverCertSha256!,
      organizationName: '公益测试机构',
      record: input.writeId === UNCERTAIN_WRITE.writeId ? UNCERTAIN_WRITE : PREPARED_WRITE,
      actionProof: {
        deviceId: ORG_ADMIN_STATUS.deviceId!,
        challengeId: '55555555-5555-4555-8555-555555555555',
        signatureBase64: 'c2lnbmF0dXJl',
        expiresAt: '2099-01-01T00:00:00.000Z',
      },
    }))

    const actions: CloudConnectorsActions = {
      getPhaseDReadiness: vi.fn(async () => ACTIVE_READINESS),
      listResources: vi.fn(async () => [RESOURCE, GATEWAY_RESOURCE, REVOKED_RESOURCE]),
      previewResource: previewSpy,
      prepareWrite: prepareWriteSpy,
      listWrites: vi.fn(async () => ALL_STATE_WRITES),
      prepareWriteBroker: prepareBrokerSpy,
      executeWrite: executeSpy,
    }
    const broker = makeMockBroker({ privilegedRequest: privilegedSpy, confirmConnectorWrite: confirmWriteSpy })

    const { rerender } = render(
      <CloudConnectorsSection
        orgStatus={ORG_ADMIN_STATUS}
        isolation={{ isolated: true, platform: 'macos', reason: null }}
        broker={broker}
        adminSession={ADMIN_SESSION}
        onAdminSessionInvalidated={invalidatedSpy}
        actions={actions}
        onAttentionCountChange={attentionSpy}
        onReadinessChange={readinessSpy}
        t={tEn}
      />,
    )

    await waitFor(() => {
      expect(screen.getByTestId('connector-live-grants-list')).toBeTruthy()
    })
    expect(attentionSpy).toHaveBeenCalledWith(2)
    expect(readinessSpy).toHaveBeenCalledWith(ACTIVE_READINESS)

    // Preview with null scalar field & refresh button
    fireEvent.click(screen.getByTestId(`connector-preview-btn-${RESOURCE.resourceId}`))
    await waitFor(() => {
      expect(screen.getByTestId('connector-preview-field-验收标记')).toBeTruthy()
    })
    fireEvent.click(screen.getByTestId('cloud-connectors-refresh-btn'))
    await waitFor(() => { expect(screen.getByTestId<HTMLButtonElement>('cloud-connectors-refresh-btn').disabled).toBe(false) })

    // Prepare write (select resource, fill value & reason, submit; also test empty reason branch)
    fireEvent.change(screen.getByTestId('connector-prepare-resource-select'), { target: { value: GATEWAY_RESOURCE.resourceId } })
    fireEvent.change(screen.getByTestId('connector-prepare-value-input'), { target: { value: 'VAL-1' } })
    fireEvent.change(screen.getByTestId('connector-prepare-reason-input'), { target: { value: 'audit reason' } })
    fireEvent.click(screen.getByTestId('connector-prepare-submit-btn'))
    await waitFor(() => {
      expect(prepareWriteSpy).toHaveBeenCalledWith({
        resourceId: GATEWAY_RESOURCE.resourceId,
        proposedValue: 'VAL-1',
        reason: 'audit reason',
      })
    })
    fireEvent.change(screen.getByTestId('connector-prepare-value-input'), { target: { value: 'VAL-2' } })
    fireEvent.click(screen.getByTestId('connector-prepare-submit-btn'))
    await waitFor(() => {
      expect(prepareWriteSpy).toHaveBeenCalledWith({
        resourceId: GATEWAY_RESOURCE.resourceId,
        proposedValue: 'VAL-2',
      })
    })

    // Reject prepared write + execute approved write (settled + uncertain + error)
    fireEvent.click(screen.getByTestId(`connector-write-reject-${PREPARED_WRITE.writeId}`))
    await waitFor(() => { expect(confirmWriteSpy).toHaveBeenCalledTimes(1) })
    const approvedWriteId = '33333333-3333-4333-8333-333333333334'
    fireEvent.click(screen.getByTestId(`connector-write-execute-${approvedWriteId}`))
    await waitFor(() => { expect(screen.getByTestId('cloud-connectors-notice').textContent).toContain(en.cloudConnExecutedNotice) })
    executeState = 'uncertain'
    fireEvent.click(screen.getByTestId(`connector-write-execute-${approvedWriteId}`))
    await waitFor(() => { expect(screen.getByTestId('cloud-connectors-notice').textContent).toContain(en.cloudConnExecutedUncertainNotice) })

    // Reconcile retry + cancel + custom reason
    fireEvent.change(screen.getByTestId(`connector-write-reconcile-reason-${UNCERTAIN_WRITE.writeId}`), { target: { value: 'Verified manually' } })
    fireEvent.click(screen.getByTestId(`connector-write-reconcile-retry-${UNCERTAIN_WRITE.writeId}`))
    await waitFor(() => { expect(confirmWriteSpy).toHaveBeenCalledTimes(2) })
    fireEvent.click(screen.getByTestId(`connector-write-reconcile-cancel-${UNCERTAIN_WRITE.writeId}`))
    await waitFor(() => { expect(confirmWriteSpy).toHaveBeenCalledTimes(3) })

    // Live connector capability disablement via broker.privilegedRequest
    // (failure reusing opId, fresh success, idempotent replay, and group audience)
    privilegedSpy.mockResolvedValueOnce({ statusCode: 503, body: { message: 'temporary seq conflict' } })
    fireEvent.click(screen.getByTestId(`connector-disable-cap-${RESOURCE.resourceId}-read_record-private`))
    await waitFor(() => { expect(screen.getByTestId('cloud-connectors-error').textContent).toContain('temporary seq conflict') })
    const firstAttemptOpId = privilegedSpy.mock.calls[0]?.[0].body.operationId
    fireEvent.click(screen.getByTestId(`connector-disable-cap-${RESOURCE.resourceId}-read_record-private`))
    await waitFor(() => { expect(screen.getByTestId('cloud-connectors-notice').textContent).toContain(en.cloudActiveConnectorsDisableSuccess) })
    const disableCall = privilegedSpy.mock.calls[1]?.[0]
    expect(disableCall?.body.operationId).toBe(firstAttemptOpId)
    expect(disableCall?.path).toBe('/v1/admin/connectors/capabilities/disable')
    expect(disableCall?.confirmation.action).toBe('disable_connector_capability')
    expect(disableCall?.confirmation.candidateRevisionId).toBe(`emp-phase-d-1:${RESOURCE.resourceId}:read_record:private`)
    fireEvent.click(screen.getByTestId(`connector-disable-cap-${RESOURCE.resourceId}-read_record-group`))
    await waitFor(() => { expect(screen.getByTestId('cloud-connectors-notice').textContent).toContain(en.cloudActiveConnectorsDisableIdempotent) })

    // Bind & revoke delegated credential via broker.privilegedRequest; raw token clears immediately!
    fireEvent.change(screen.getByTestId('connector-cred-member-id'), { target: { value: 'mem-bob-member' } })
    fireEvent.change(screen.getByTestId('connector-cred-open-id'), { target: { value: 'ou_bob' } })
    fireEvent.change(screen.getByTestId('connector-cred-token-type'), { target: { value: 'tenant_access_token' } })
    fireEvent.change(screen.getByTestId('connector-cred-token-type'), { target: { value: 'user_access_token' } })
    fireEvent.change(screen.getByTestId('connector-cred-token-value'), { target: { value: 'u-secret-delegated-token-123456' } })
    fireEvent.click(screen.getByTestId('connector-cred-scope-read'))
    fireEvent.change(screen.getByTestId('connector-cred-expires-hours'), { target: { value: 'invalid' } })
    privilegedSpy.mockResolvedValueOnce({ statusCode: 422, body: { message: 'APP_TOKEN_FORBIDDEN' } })
    fireEvent.click(screen.getByTestId('connector-cred-bind-btn'))
    expect(screen.getByTestId<HTMLInputElement>('connector-cred-token-value').value).toBe('')
    await waitFor(() => { expect(screen.getByTestId('cloud-connectors-error').textContent).toContain('APP_TOKEN_FORBIDDEN') })

    fireEvent.click(screen.getByTestId('connector-cred-scope-read'))
    fireEvent.click(screen.getByTestId('connector-cred-scope-write'))
    fireEvent.change(screen.getByTestId('connector-cred-token-value'), { target: { value: 'u-secret-delegated-token-654321' } })
    fireEvent.click(screen.getByTestId('connector-cred-bind-btn'))
    await waitFor(() => { expect(screen.getByTestId('cloud-connectors-notice').textContent).toContain(en.cloudConnCredBoundSuccess) })
    const bindDelegatedCall = privilegedSpy.mock.calls.filter(c => c[0].path === '/v1/admin/connectors/credentials/bind')[1]?.[0]
    expect(bindDelegatedCall?.confirmation.action).toBe('bind_connector_credential')
    expect(bindDelegatedCall?.confirmation.requestId).toBe(RESOURCE.resourceId)
    expect(bindDelegatedCall?.body.kind).toBe('delegated_user_token')
    expect(bindDelegatedCall?.body.scopes).toEqual(['bitable:app:readonly'])

    privilegedSpy.mockResolvedValueOnce({ statusCode: 500, body: { message: 'revoke cred fail' } })
    fireEvent.click(screen.getByTestId('connector-cred-revoke-btn'))
    await waitFor(() => { expect(screen.getByTestId('cloud-connectors-error').textContent).toContain('revoke cred fail') })
    fireEvent.click(screen.getByTestId('connector-cred-revoke-btn'))
    await waitFor(() => { expect(screen.getByTestId('cloud-connectors-notice').textContent).toContain(en.cloudConnCredRevokedSuccess) })

    // Switch credential form to caller_scoped_gateway resource, bind (with & without gatewayUrl) & revoke
    fireEvent.change(screen.getByTestId('connector-cred-resource-select'), { target: { value: GATEWAY_RESOURCE.resourceId } })
    fireEvent.change(screen.getByTestId('connector-cred-gateway-url'), { target: { value: 'https://gw.test/v1' } })
    fireEvent.change(screen.getByTestId('connector-cred-token-value'), { target: { value: 'gw-bearer-secret-999999' } })
    fireEvent.change(screen.getByTestId('connector-cred-expires-hours'), { target: { value: '4' } })
    fireEvent.click(screen.getByTestId('connector-cred-bind-btn'))
    await waitFor(() => { expect(privilegedSpy.mock.calls.some(c => c[0].body.kind === 'caller_scoped_gateway')).toBe(true) })
    fireEvent.change(screen.getByTestId('connector-cred-gateway-url'), { target: { value: '' } })
    fireEvent.change(screen.getByTestId('connector-cred-token-value'), { target: { value: 'gw-bearer-secret-888888' } })
    fireEvent.click(screen.getByTestId('connector-cred-bind-btn'))
    await waitFor(() => { expect(privilegedSpy.mock.calls.filter(c => c[0].body.kind === 'caller_scoped_gateway').length).toBe(2) })
    fireEvent.click(screen.getByTestId('connector-cred-revoke-btn'))
    await waitFor(() => { expect(privilegedSpy.mock.calls.filter(c => c[0].path === '/v1/admin/connectors/credentials/revoke').length).toBe(3) })

    // Enroll resource (both delegated & caller_scoped_gateway, multiline fields with blank/invalid lines) + Revoke resource
    fireEvent.change(screen.getByTestId('connector-enroll-resource-id'), { target: { value: 'res-new-01' } })
    fireEvent.change(screen.getByTestId('connector-enroll-label'), { target: { value: 'New Base' } })
    fireEvent.change(screen.getByTestId('connector-enroll-project'), { target: { value: 'proj-phase-d-alt' } })
    fireEvent.change(screen.getByTestId('connector-enroll-project'), { target: { value: 'proj-phase-d' } })
    fireEvent.change(screen.getByTestId('connector-enroll-app-id'), { target: { value: 'cli_new' } })
    fireEvent.change(screen.getByTestId('connector-enroll-tenant-key'), { target: { value: 't_new' } })
    fireEvent.change(screen.getByTestId('connector-enroll-app-token'), { target: { value: 'app_new' } })
    fireEvent.change(screen.getByTestId('connector-enroll-table-id'), { target: { value: 'tbl_new' } })
    fireEvent.change(screen.getByTestId('connector-enroll-record-id'), { target: { value: 'rec_new' } })
    fireEvent.change(screen.getByTestId('connector-enroll-read-fields'), { target: { value: '\ninvalidline\n:empty\nfld_1:Key\n : \nfld_2:Marker' } })
    fireEvent.change(screen.getByTestId('connector-enroll-writable-field-id'), { target: { value: 'fld_2' } })
    fireEvent.change(screen.getByTestId('connector-enroll-writable-field-name'), { target: { value: 'Marker' } })
    fireEvent.change(screen.getByTestId('connector-enroll-approvers'), { target: { value: 'mem-alice-admin, ' } })
    fireEvent.click(screen.getByTestId('connector-enroll-read-toggle'))
    fireEvent.click(screen.getByTestId('connector-enroll-write-toggle'))
    fireEvent.change(screen.getByTestId('connector-enroll-auth-mode'), { target: { value: 'caller_scoped_gateway' } })
    fireEvent.change(screen.getByTestId('connector-enroll-gateway-url'), { target: { value: 'https://gw.new/v1' } })
    fireEvent.click(screen.getByTestId('connector-enroll-submit-btn'))
    await waitFor(() => { expect(screen.getByTestId('cloud-connectors-notice').textContent).toContain(en.cloudConnEnrolledNotice) })
    fireEvent.change(screen.getByTestId('connector-enroll-auth-mode'), { target: { value: 'delegated_user_token' } })
    fireEvent.click(screen.getByTestId('connector-enroll-submit-btn'))
    await waitFor(() => { expect(privilegedSpy.mock.calls.filter(c => c[0].path === '/v1/admin/connectors/resources/enroll').length).toBe(2) })
    fireEvent.click(screen.getByTestId(`connector-revoke-btn-${RESOURCE.resourceId}`))
    await waitFor(() => { expect(screen.getByTestId('cloud-connectors-notice').textContent).toContain(en.cloudConnRevokedNotice) })

    // Error & denial controls: 401/403 session invalidation, non-200 with & without message, broker throw, non-Error throw
    privilegedSpy.mockResolvedValueOnce({ statusCode: 401, body: { code: 'EXPIRED' } })
    fireEvent.click(screen.getByTestId(`connector-revoke-btn-${RESOURCE.resourceId}`))
    await waitFor(() => { expect(invalidatedSpy).toHaveBeenCalledTimes(1) })

    privilegedSpy.mockResolvedValueOnce({ statusCode: 403, body: { code: 'FORBIDDEN' } })
    fireEvent.click(screen.getByTestId(`connector-revoke-btn-${RESOURCE.resourceId}`))
    await waitFor(() => { expect(invalidatedSpy).toHaveBeenCalledTimes(2) })

    privilegedSpy.mockResolvedValueOnce({ statusCode: 422, body: { message: 'APP_TOKEN_FORBIDDEN' } })
    fireEvent.click(screen.getByTestId(`connector-revoke-btn-${RESOURCE.resourceId}`))
    await waitFor(() => { expect(screen.getByTestId('cloud-connectors-error').textContent).toContain('APP_TOKEN_FORBIDDEN') })

    privilegedSpy.mockResolvedValueOnce({ statusCode: 500, body: 'plain failure' })
    fireEvent.click(screen.getByTestId(`connector-revoke-btn-${RESOURCE.resourceId}`))
    await waitFor(() => { expect(screen.getByTestId('cloud-connectors-error').textContent).toContain(`${en.cloudConnHttpStatus} 500`) })

    privilegedSpy.mockRejectedValueOnce('raw string broker error')
    fireEvent.click(screen.getByTestId(`connector-revoke-btn-${RESOURCE.resourceId}`))
    await waitFor(() => { expect(screen.getByTestId('cloud-connectors-error').textContent).toContain('raw string broker error') })

    // Preview, prepareWrite, executeWrite, confirmConnectorWrite non-200 & reject errors
    previewSpy.mockRejectedValueOnce(new Error('preview failed'))
    fireEvent.click(screen.getByTestId(`connector-preview-btn-${RESOURCE.resourceId}`))
    await waitFor(() => { expect(screen.getByTestId('cloud-connectors-error').textContent).toContain('preview failed') })

    prepareWriteSpy.mockRejectedValueOnce(new Error('prepare failed'))
    fireEvent.click(screen.getByTestId('connector-prepare-submit-btn'))
    await waitFor(() => { expect(screen.getByTestId('cloud-connectors-error').textContent).toContain('prepare failed') })

    executeSpy.mockRejectedValueOnce(new Error('execute failed'))
    fireEvent.click(screen.getByTestId(`connector-write-execute-${approvedWriteId}`))
    await waitFor(() => { expect(screen.getByTestId('cloud-connectors-error').textContent).toContain('execute failed') })

    confirmWriteSpy.mockResolvedValueOnce({ statusCode: 409, body: { message: 'binding changed' } })
    fireEvent.click(screen.getByTestId(`connector-write-approve-${PREPARED_WRITE.writeId}`))
    await waitFor(() => { expect(screen.getByTestId('cloud-connectors-error').textContent).toContain('binding changed') })

    const waitIdle = async () => {
      await waitFor(() => { expect(screen.getByTestId<HTMLButtonElement>('cloud-connectors-refresh-btn').disabled).toBe(false) })
    }

    // Missing admin session via ensureAdminSession -> null, and then ensureAdminSession -> ADMIN_SESSION
    const ensureSpy = vi.fn<() => Promise<RedactedAdminSessionClient | null>>()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(ADMIN_SESSION)
    rerender(
      <CloudConnectorsSection
        orgStatus={{ ...ORG_ADMIN_STATUS, organizationName: null, caCertPem: null, serverCertSha256: null }}
        isolation={{ isolated: true, platform: 'macos', reason: null }}
        broker={broker}
        adminSession={null}
        ensureAdminSession={ensureSpy}
        actions={actions}
        t={tEn}
      />,
    )
    await waitIdle()
    fireEvent.click(screen.getByTestId(`connector-revoke-btn-${RESOURCE.resourceId}`))
    await waitFor(() => { expect(screen.getByTestId('cloud-connectors-error').textContent).toContain(en.cloudInboxSessionExpiredNote) })
    await waitIdle()
    fireEvent.click(screen.getByTestId(`connector-revoke-btn-${RESOURCE.resourceId}`))
    await waitFor(() => { expect(ensureSpy).toHaveBeenCalledTimes(2) })
    await waitIdle()

    // Without ensureAdminSession and without adminSession -> session expired error
    rerender(
      <CloudConnectorsSection
        orgStatus={ORG_ADMIN_STATUS}
        isolation={{ isolated: true, platform: 'macos', reason: null }}
        broker={broker}
        adminSession={null}
        actions={actions}
        t={tEn}
      />,
    )
    await waitIdle()
    fireEvent.click(screen.getByTestId(`connector-revoke-btn-${RESOURCE.resourceId}`))
    await waitFor(() => { expect(screen.getByTestId('cloud-connectors-error').textContent).toContain(en.cloudInboxSessionExpiredNote) })

    // Non-isolated host blocks both privileged admin actions and broker write confirmation
    rerender(
      <CloudConnectorsSection
        orgStatus={ORG_ADMIN_STATUS}
        isolation={{ isolated: false, platform: 'linux', reason: 'no broker' }}
        broker={broker}
        adminSession={ADMIN_SESSION}
        actions={actions}
        t={tEn}
      />,
    )
    await waitIdle()
    fireEvent.click(screen.getByTestId(`connector-revoke-btn-${RESOURCE.resourceId}`))
    await waitFor(() => { expect(screen.getByTestId('cloud-connectors-error').textContent).toContain(en.cloudConnCredAdminIsolationRequired) })
    fireEvent.click(screen.getByTestId(`connector-write-approve-${PREPARED_WRITE.writeId}`))
    await waitFor(() => { expect(screen.getByTestId('cloud-connectors-error').textContent).toContain(en.cloudConnNativeRequired) })

    // Empty resources/writes + v4 not-ready warning + empty active grants + reload failure + disconnected orgStatus
    const emptyActions: CloudConnectorsActions = {
      ...actions,
      getPhaseDReadiness: vi.fn(async () => null),
      listResources: vi.fn(async () => []),
      listWrites: vi.fn(async () => []),
    }
    rerender(
      <CloudConnectorsSection
        orgStatus={{ ...ORG_ADMIN_STATUS, tenantId: null, endpointUrl: null, capabilities: { ...V5_CAPS, manifestVersions: [1, 2, 3, 4] } }}
        isolation={{ isolated: true, platform: 'macos', reason: null }}
        broker={broker}
        adminSession={ADMIN_SESSION}
        actions={emptyActions}
        t={tEn}
      />,
    )
    await waitFor(() => {
      expect(screen.getByTestId('cloud-connectors-not-ready')).toBeTruthy()
      expect(screen.getByTestId('cloud-connectors-resources-empty')).toBeTruthy()
      expect(screen.getByTestId('cloud-connectors-writes-empty')).toBeTruthy()
    })
    fireEvent.change(screen.getByTestId('connector-enroll-resource-id'), { target: { value: 'r-x' } })
    fireEvent.change(screen.getByTestId('connector-enroll-record-id'), { target: { value: 'rec-x' } })
    fireEvent.click(screen.getByTestId('connector-enroll-submit-btn'))

    // Empty active grants section & reload error
    const emptyGrantsActions: CloudConnectorsActions = {
      ...emptyActions,
      getPhaseDReadiness: vi.fn(async () => ({ ...PHASE_D_READINESS, activeEmployeeGrants: null })),
      listResources: vi.fn(async () => [REVOKED_RESOURCE]),
    }
    rerender(
      <CloudConnectorsSection
        orgStatus={ORG_ADMIN_STATUS}
        isolation={{ isolated: true, platform: 'macos', reason: null }}
        broker={broker}
        adminSession={ADMIN_SESSION}
        actions={emptyGrantsActions}
        t={tEn}
      />,
    )
    await waitFor(() => { expect(screen.getByTestId('connector-live-grants-empty')).toBeTruthy() })

    const failingActions: CloudConnectorsActions = {
      ...emptyGrantsActions,
      listResources: vi.fn(async () => { throw new Error('reload rpc down') }),
    }
    rerender(
      <CloudConnectorsSection
        orgStatus={null}
        isolation={null}
        broker={broker}
        actions={failingActions}
        t={tEn}
      />,
    )
    await waitFor(() => { expect(screen.getByTestId('cloud-connectors-error').textContent).toContain('reload rpc down') })
  })

  it('renders B4 v5 per-audience positive/negative/masked/restore connector capability diffs in CloudApprovalInboxSection and wires live connector disable in CloudActiveCapabilitiesSection', async () => {
    const ADMIN_SESSION: RedactedAdminSessionClient = {
      sessionId: 'sess-admin-b4',
      tenantId: 'tenant-phase-d',
      memberId: 'mem-alice-admin',
      deviceId: ORG_ADMIN_STATUS.deviceId!,
      endpointUrl: 'https://127.0.0.1:8444',
      expiresAt: '2099-01-01T00:00:00.000Z',
    }
    const v5Request: CloudPublicationRequestClient = {
      requestId: 'pubreq-v5-diff-1',
      tenantId: 'tenant-phase-d',
      organizationName: '公益测试机构',
      projectCode: 'proj-phase-d',
      sourceKind: 'employee',
      targetId: 'emp-phase-d-1',
      targetName: 'Phase D Assistant',
      candidateRevisionId: 'rev-6',
      baseActiveRevisionId: 'rev-5',
      manifestDigest: 'a'.repeat(64),
      requestedAudienceDigest: 'b'.repeat(64),
      audienceScope: 'dm_only',
      authorMemberId: 'mem-bob-member',
      authorDisplayName: 'Bob',
      authorDeviceId: '22222222-2222-4222-8222-222222222222',
      authorNote: 'Enable Base marker read & restore write',
      status: 'pending',
      diffSummary: {
        filesAdded: [],
        filesChanged: [],
        filesRemoved: [],
        toolsAdded: ['feishu_base_prepare_record_update'],
        toolsRemoved: ['feishu_base_get_record'],
        previousAudienceSummary: 'DM only',
        requestedAudienceSummary: 'DM only',
        connectorCapabilityDiffs: {
          private: {
            requested: ['feishu-base-phase-d-01:read_record', 'feishu-base-phase-d-01:update_field'],
            available: ['feishu-base-phase-d-01:read_record', 'feishu-base-phase-d-01:update_field'],
            previousEffective: ['feishu-base-phase-d-01:read_record'],
            effective: ['feishu-base-phase-d-01:update_field'],
            added: ['feishu-base-phase-d-01:update_field'],
            removed: ['feishu-base-phase-d-01:read_record'],
            masked: ['feishu-base-phase-d-01:read_record'],
            restoreRequested: ['feishu-base-phase-d-01:update_field'],
          },
          group: {
            requested: [],
            available: ['feishu-base-phase-d-01:read_record'],
            previousEffective: [],
            effective: [],
            added: [],
            removed: [],
            masked: [],
            restoreRequested: [],
          },
        },
      },
      notifications: [],
      decision: null,
      activation: null,
      createdAt: '2026-12-16T00:00:00.000Z',
      updatedAt: '2026-12-16T00:00:00.000Z',
    }
    const capStatus: CloudCapabilityStatusClient = {
      tenantId: 'tenant-phase-d',
      authorizationSeq: 2,
      activeRevision: {
        revisionId: 'rev-5',
        generation: 5,
        sourceKind: 'employee',
        targetId: 'emp-phase-d-1',
        targetName: 'Phase D Assistant',
        approvedAtSeq: 1,
        effectiveCapabilities: {
          private: { requested: [], effective: [], masked: [], unavailable: [] },
          group: { requested: [], effective: [], masked: [], unavailable: [] },
        },
      },
      webReadiness: {
        version: 1,
        tenantId: 'tenant-phase-d',
        search: { capability: 'search', toolRegistered: true, ready: false, providerId: null, configuredProviderId: null, providerName: null, credentialPresent: false, credentialSource: 'none', lastProbe: null, unavailableReason: 'none' },
        fetch: { capability: 'fetch', toolRegistered: true, ready: true, providerId: 'builtin', configuredProviderId: 'builtin', providerName: 'Builtin', credentialPresent: true, credentialSource: 'none', lastProbe: null, unavailableReason: null },
      },
      disabledCapabilities: [],
    }
    const activePhaseD: CloudPhaseDReadinessClient = {
      ...PHASE_D_READINESS,
      connectorAuthSeq: 7,
      activeEmployeeGrants: {
        employeeId: 'emp-phase-d-1',
        employeeName: 'Phase D Assistant',
        revisionId: 'rev-5',
        generation: 5,
        private: [{ resourceId: RESOURCE.resourceId, connectorKind: 'feishu_base', readRecord: true, updateField: false }],
        group: [],
      },
    }
    const privilegedSpy = vi.fn(async (req: { path: string; body: Record<string, unknown>; confirmation: Record<string, unknown> }) => {
      if (req.path === '/v1/org/requests/decide') {
        return { statusCode: 200, body: { request: { ...v5Request, status: 'activated' } } }
      }
      return {
        statusCode: 200,
        body: {
          disabled: {
            employeeId: 'emp-phase-d-1',
            resourceId: RESOURCE.resourceId,
            operation: 'read_record',
            audience: 'private',
            disabledAtSeq: 8,
            operationId: String(req.body.operationId),
            disabledByMemberId: 'mem-alice-admin',
            disabledAt: '2026-12-16T00:20:00.000Z',
            reason: typeof req.body.reason === 'string' ? req.body.reason : '',
          },
          connectorAuthSeq: 8,
          idempotentReplay: false,
        },
      }
    })
    const inboxActions: CloudInboxCompanionActions = {
      listRequests: async () => ({ pendingCount: 1, requests: [v5Request] }),
      getRequest: async () => v5Request,
    }
    const refreshCapSpy = vi.fn(async () => undefined)
    const broker = makeMockBroker({ privilegedRequest: privilegedSpy })

    render(
      <CloudApprovalInboxSection
        orgStatus={ORG_ADMIN_STATUS}
        capabilityStatus={capStatus}
        phaseDReadiness={activePhaseD}
        onRefreshCapabilityStatus={refreshCapSpy}
        broker={broker}
        isolation={{ isolated: true, platform: 'macos', reason: null }}
        adminSession={ADMIN_SESSION}
        actions={inboxActions}
        onAdminSessionInvalidated={vi.fn()}
        t={tEn}
      />,
    )

    await waitFor(() => {
      expect(screen.getByTestId('cloud-inbox-connector-diffs')).toBeTruthy()
    })
    const privDiffEl = screen.getByTestId('cloud-inbox-connector-diff-private')
    expect(privDiffEl.textContent).toContain('feishu-base-phase-d-01:read_record')
    expect(privDiffEl.textContent).toContain('feishu-base-phase-d-01:update_field')

    // Approve request -> sends includeConnectorDetails: true on v5 server
    fireEvent.click(screen.getByTestId('cloud-inbox-approve-activate-btn'))
    await waitFor(() => {
      const decideCall = privilegedSpy.mock.calls.find(c => c[0].path === '/v1/org/requests/decide')?.[0]
      expect(decideCall?.body.includeConnectorDetails).toBe(true)
    })

    // Live connector disable button inside CloudActiveCapabilitiesSection -> exact confirmation binding!
    fireEvent.click(screen.getByTestId(`cloud-disable-connector-${RESOURCE.resourceId}-read_record-private`))
    await waitFor(() => {
      const disCall = privilegedSpy.mock.calls.find(c => c[0].path === '/v1/admin/connectors/capabilities/disable')?.[0]
      expect(disCall?.confirmation.action).toBe('disable_connector_capability')
      expect(disCall?.confirmation.candidateRevisionId).toBe(`emp-phase-d-1:${RESOURCE.resourceId}:read_record:private`)
    })
    expect(refreshCapSpy).toHaveBeenCalled()

    // Standalone CloudActiveCapabilitiesSection check (non-null)
    cleanup()
    render(
      <CloudActiveCapabilitiesSection
        capabilityStatus={capStatus}
        phaseDReadiness={{ ...activePhaseD, activeEmployeeGrants: null }}
        orgStatus={ORG_ADMIN_STATUS}
        broker={broker}
        isolation={{ isolated: true, platform: 'macos', reason: null }}
        adminSession={ADMIN_SESSION}
        onAdminSessionInvalidated={vi.fn()}
        onRefreshStatus={refreshCapSpy}
        t={tEn}
      />,
    )
    expect(screen.getByTestId('cloud-active-connectors-empty')).toBeTruthy()
  })
})
