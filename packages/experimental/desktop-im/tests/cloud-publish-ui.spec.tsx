// @vitest-environment jsdom
/**
 * User-accessible Desktop Settings UI verification for Resident team service
 * enrollment, desktop preflight, independent Linux validation, staged activation,
 * rollback, local App ID ownership transfer, and guided Feishu group binding in en and zh.
 */

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ImSettings, type ImSettingsActions } from '../src/client/ImSettings.tsx'
import type { ResidentCloudActions } from '../src/client/ResidentPublishPanel.tsx'
import { en, zh, type ImLocaleKey } from '../src/client/locales.ts'
import type { ImSnapshot } from '../src/schema.ts'
import type {
  CloudActivateResult,
  CloudGroupBindingBeginResult,
  CloudGroupBindingConfirmResult,
  CloudInspectResult,
  CloudPreflightResult,
  CloudStageResult,
  PublishCandidate,
  ResidentAdminStatus,
} from '../src/cloud-publish-schema.ts'

afterEach(cleanup)

function makeCloudFixture() {
  const digest = 'a'.repeat(64)
  const fileSha = 'b'.repeat(64)
  let enrolled = false
  let localFeishuEnabled = true

  const capabilities = {
    protocolVersions: [1],
    manifestVersions: [1],
    runtimeVersion: '0.2.1-alpha.1',
    tenantId: 'tenant-a',
    platform: 'linux' as const,
    installedTools: ['ask_user_question', 'read', 'write', 'edit'],
    installedSkills: [],
    supportedStandingTeams: ['document', 'case', 'comms'] as ('document' | 'case' | 'comms')[],
    availableModelRoutes: [{ provider: 'deepseek-official', model: 'deepseek-chat' }],
    provisionedModelCredentialRefs: ['cred-deepseek-prod'],
    authorizedProjects: ['proj-alpha'],
    limits: { maxFiles: 64, maxFileBytes: 2_097_152, maxTotalBytes: 8_388_608, maxPromptChars: 32_768 },
  }

  const makeStatus = (): ResidentAdminStatus => ({
    configured: true,
    enrolled,
    endpointUrl: 'https://127.0.0.1:8443',
    tenantId: enrolled ? 'tenant-a' : null,
    tokenId: enrolled ? '22222222-2222-4222-8222-222222222222' : null,
    negotiatedProtocolVersion: enrolled ? 1 : null,
    capabilities: enrolled ? capabilities : null,
    localFeishuAppId: 'cli_shared_app',
    localFeishuEnabled,
    localFeishuPairingActive: false,
    transferredApps: localFeishuEnabled
      ? {}
      : { cli_shared_app: { recordedAt: '2026-12-01T00:00:00.000Z', localStoppedConfirmedAt: '2026-12-01T00:00:01.000Z' } },
  })

  const candidates: PublishCandidate[] = [
    {
      kind: 'employee',
      id: 'emp-1',
      name: '周报专员',
      description: '编写项目周报',
      revision: 2,
      rosterTemplate: null,
      rosterSupported: true,
      seatCount: 1,
      seats: [{
        seatId: 'lead',
        name: '周报专员',
        role: 'lead',
        responsibility: '编写项目周报',
        modelRoute: { provider: 'deepseek-official', model: 'deepseek-chat' },
        hasLocalOnlyCapabilities: true,
        localOnlyDependencies: ['tool:mcp__cua-driver__click'],
      }],
    },
  ]

  const manifest = {
    manifestVersion: 1,
    protocolVersion: 1,
    tenantId: 'tenant-a',
    projectCode: 'proj-alpha',
    guidelinesFile: 'guidelines.md',
    sourceKind: 'employee' as const,
    dispatchTarget: { kind: 'agent' as const, assistantId: 'emp-1' },
    target: { id: 'emp-1', name: '周报专员', sourceRevision: 2 },
    seats: [{
      seatId: 'lead',
      sourceProfileId: 'emp-1',
      role: 'lead' as const,
      name: '周报专员',
      responsibility: '编写项目周报',
      prompt: '先读规范',
      modelRoute: { provider: 'deepseek-official', model: 'deepseek-chat' },
      modelCredentialRef: 'cred-deepseek-prod',
      requiredTools: ['read', 'write', 'edit', 'ask_user_question'],
      requiredSkills: [],
    }],
    files: [{ relativePath: 'guidelines.md', bytes: 42, sha256: fileSha, groupReadable: false }],
    desiredAudience: {
      dmMode: 'verified_grant_only' as const,
      groupReadable: false,
      groupDeliveryPolicy: 'group_notice_and_dm' as const,
      approvers: [],
      readers: [],
    },
  }

  let activeRev = 'rev-0'
  let generation = 0
  let ingressEnabled = false
  let listenerState: 'active' | 'stopped' = 'active'
  let releasedApps: CloudInspectResult['feishuListener']['releasedApps'] = {}
  let routes: CloudInspectResult['routes'] = []

  const makeInspect = (): CloudInspectResult => ({
    tenantId: 'tenant-a',
    capabilities,
    active: {
      id: 'current',
      tenantId: 'tenant-a',
      activeRevisionId: activeRev,
      generation,
      previousRevisionId: activeRev === 'rev-1' ? 'rev-0' : null,
      previousGeneration: activeRev === 'rev-1' ? 0 : null,
      pendingActivation: null,
      releasedFeishuApps: releasedApps,
      updatedAt: '2026-12-01T00:00:00.000Z',
    },
    revisions: [
      {
        revisionId: 'rev-0',
        tenantId: 'tenant-a',
        projectCode: 'proj-alpha',
        uploadRequestId: 'seed',
        manifestDigest: digest,
        manifest: null,
        snapshotVersion: null,
        snapshotPath: null,
        status: activeRev === 'rev-0' ? 'active' : 'superseded',
        generation: 0,
        ingressEnabled: false,
        createdAt: '2026-12-01T00:00:00.000Z',
        activatedAt: '2026-12-01T00:00:00.000Z',
        supersededAt: activeRev === 'rev-0' ? null : '2026-12-01T00:01:00.000Z',
        createdByTokenId: 'system-seed',
        lastActivationRequestId: 'seed',
        lastError: null,
      },
      ...(activeRev === 'rev-1'
        ? [{
          revisionId: 'rev-1',
          tenantId: 'tenant-a',
          projectCode: 'proj-alpha',
          uploadRequestId: 'up-1',
          manifestDigest: digest,
          manifest,
          snapshotVersion: 'v1',
          snapshotPath: '/var/lib/dsh/v1',
          status: 'active' as const,
          generation: 1,
          ingressEnabled,
          createdAt: '2026-12-01T00:01:00.000Z',
          activatedAt: '2026-12-01T00:01:00.000Z',
          supersededAt: null,
          createdByTokenId: '22222222-2222-4222-8222-222222222222',
          lastActivationRequestId: 'act-1',
          lastError: null,
        }]
        : []),
    ],
    routes,
    activeChallenges: [],
    feishuListener: {
      verification: 'verified',
      configuredAppId: 'cli_shared_app',
      listenerState,
      ingressEnabled,
      releasedApps,
    },
    auditLog: [],
  })

  const cloud: ResidentCloudActions = {
    pickDirectory: vi.fn(async () => '/Users/pilot/project'),
    getStatus: vi.fn(async () => makeStatus()),
    configureEndpoint: vi.fn(async () => makeStatus()),
    probeServer: vi.fn(async () => ({ protocolVersion: 1, status: makeStatus() })),
    enroll: vi.fn(async () => { enrolled = true; return makeStatus() }),
    rotateToken: vi.fn(async () => makeStatus()),
    listCandidates: vi.fn(async () => candidates),
    preflight: vi.fn(async (input: { readonly stripLocalOnlyCapabilities?: boolean | undefined }): Promise<CloudPreflightResult> => {
      const ok = input.stripLocalOnlyCapabilities === true
      return {
        manifest,
        validation: {
          ok,
          checkedBy: 'desktop-preflight',
          protocolVersion: 1,
          manifestDigest: digest,
          resolvedDispatchTarget: ok ? { kind: 'agent', assistantId: 'emp-1' } : null,
          issues: ok
            ? []
            : [{
              severity: 'error',
              code: 'LOCAL_DESKTOP_CONTROL',
              seatId: 'lead',
              dependency: 'mcp__cua-driver__click',
              message: 'Local desktop control capability cannot run on Linux',
              remediation: 'Remove Cua from this cloud revision',
            }],
          seatSummaries: [{
            seatId: 'lead',
            name: '周报专员',
            role: 'lead',
            modelRoute: { provider: 'deepseek-official', model: 'deepseek-chat' },
            modelCredentialRef: 'cred-deepseek-prod',
            compatible: ok,
            issueCount: ok ? 0 : 1,
          }],
          includedFiles: [{ relativePath: 'guidelines.md', bytes: 42, sha256: fileSha, groupReadable: false }],
          totalBytes: 42,
        },
        remediatedItems: ok ? [{ seatId: 'lead', removed: 'tool:mcp__cua-driver__click' }] : [],
        inventorySource: 'live-linux',
      }
    }),
    validateOnServer: vi.fn(async () => ({
      desktopPreflight: {
        ok: true, checkedBy: 'desktop-preflight', protocolVersion: 1, manifestDigest: digest,
        resolvedDispatchTarget: { kind: 'agent', assistantId: 'emp-1' },
        issues: [], seatSummaries: [], includedFiles: manifest.files, totalBytes: 42,
      },
      linuxValidation: {
        ok: true, checkedBy: 'linux-runtime', protocolVersion: 1, manifestDigest: digest,
        resolvedDispatchTarget: { kind: 'agent', assistantId: 'emp-1' },
        issues: [], seatSummaries: [], includedFiles: manifest.files, totalBytes: 42,
      },
    })),
    stage: vi.fn(async (): Promise<CloudStageResult> => ({
      uploadRequestId: 'up-1',
      revision: {
        revisionId: 'rev-1', tenantId: 'tenant-a', projectCode: 'proj-alpha', uploadRequestId: 'up-1',
        manifestDigest: digest, manifest, snapshotVersion: 'v1', snapshotPath: '/var/lib/dsh/v1',
        status: 'staged', generation: 0, ingressEnabled: false,
        createdAt: '2026-12-01T00:01:00.000Z', activatedAt: null, supersededAt: null,
        createdByTokenId: '22222222-2222-4222-8222-222222222222', lastActivationRequestId: null, lastError: null,
      },
      validation: {
        ok: true, checkedBy: 'linux-runtime', protocolVersion: 1, manifestDigest: digest,
        resolvedDispatchTarget: { kind: 'agent', assistantId: 'emp-1' },
        issues: [], seatSummaries: [], includedFiles: manifest.files, totalBytes: 42,
      },
      idempotentReplay: false,
    })),
    activate: vi.fn(async (): Promise<CloudActivateResult> => {
      activeRev = 'rev-1'
      generation = 1
      const snap = makeInspect()
      const revision = snap.revisions[1]
      if (!revision) throw new Error('Expected revision 1')
      return { revision, active: snap.active, idempotentReplay: false }
    }),
    rollback: vi.fn(async (): Promise<CloudActivateResult> => {
      activeRev = 'rev-0'
      generation = 2
      const snap = makeInspect()
      const revision = snap.revisions[0]
      if (!revision) throw new Error('Expected revision 0')
      return { revision, active: snap.active, idempotentReplay: false }
    }),
    inspect: vi.fn(async () => makeInspect()),
    transferLocalOwnership: vi.fn(async () => {
      localFeishuEnabled = false
      return makeStatus()
    }),
    releaseCloudOwnership: vi.fn(async (appId: string) => {
      ingressEnabled = false
      listenerState = 'stopped'
      generation += 1
      releasedApps = {
        ...releasedApps,
        [appId]: {
          releasedAt: '2026-12-01T00:05:00.000Z',
          releaseRequestId: 'rel-ui-1',
          generation,
        },
      }
      routes = routes.map(route => ({ ...route, enabled: false, disabledAt: '2026-12-01T00:05:00.000Z' }))
      return {
        released: true as const,
        appId,
        listenerStopped: true as const,
        releasedAt: '2026-12-01T00:05:00.000Z',
        status: makeStatus(),
        idempotentReplay: false,
      }
    }),
    beginGroupBinding: vi.fn(async (): Promise<CloudGroupBindingBeginResult> => ({
      challenge: {
        challengeId: '33333333-3333-4333-8333-333333333333',
        tenantId: 'tenant-a',
        appId: 'cli_shared_app',
        projectCode: 'proj-alpha',
        targetRevisionId: activeRev,
        authorizedSender: { provider: 'feishu', appId: 'cli_shared_app', tenantId: 'org_1', family: 'open_id', value: 'ou_1' },
        status: 'pending',
        expiresAt: '2026-12-01T00:05:00.000Z',
        capturedChatId: null,
        capturedAt: null,
        confirmedAt: null,
        createdAt: '2026-12-01T00:00:00.000Z',
      },
      code: 'OCTOPUS-GRP-ABCDEF-GHJKLM-NPQRST-UVWXYZ',
    })),
    getGroupBindingStatus: vi.fn(async () => ({
      challengeId: '33333333-3333-4333-8333-333333333333',
      tenantId: 'tenant-a',
      appId: 'cli_shared_app',
      projectCode: 'proj-alpha',
      targetRevisionId: activeRev,
      authorizedSender: { provider: 'feishu', appId: 'cli_shared_app', tenantId: 'org_1', family: 'open_id', value: 'ou_1' },
      status: 'captured',
      expiresAt: '2026-12-01T00:05:00.000Z',
      capturedChatId: 'oc_captured_group',
      capturedAt: '2026-12-01T00:01:00.000Z',
      confirmedAt: null,
      createdAt: '2026-12-01T00:00:00.000Z',
    })),
    confirmGroupBinding: vi.fn(async (): Promise<CloudGroupBindingConfirmResult> => {
      const route = {
        routeId: 'cli_shared_app:oc_captured_group',
        tenantId: 'tenant-a',
        appId: 'cli_shared_app',
        projectCode: 'proj-alpha',
        revisionId: activeRev,
        generation: generation + 1,
        chatId: 'oc_captured_group',
        botOpenId: 'ou_bot_1',
        recipientPolicy: 'group_notice_and_dm' as const,
        groupReadable: false,
        approvers: [],
        enabled: true,
        confirmedByTokenId: '22222222-2222-4222-8222-222222222222',
        confirmedAt: '2026-12-01T00:02:00.000Z',
        disabledAt: null,
      }
      routes = [route]
      ingressEnabled = true
      listenerState = 'active'
      return {
        route,
        challenge: {
          challengeId: '33333333-3333-4333-8333-333333333333',
          tenantId: 'tenant-a',
          appId: 'cli_shared_app',
          projectCode: 'proj-alpha',
          targetRevisionId: activeRev,
          authorizedSender: { provider: 'feishu', appId: 'cli_shared_app', tenantId: 'org_1', family: 'open_id', value: 'ou_1' },
          status: 'confirmed',
          expiresAt: '2026-12-01T00:05:00.000Z',
          capturedChatId: 'oc_captured_group',
          capturedAt: '2026-12-01T00:01:00.000Z',
          confirmedAt: '2026-12-01T00:02:00.000Z',
          createdAt: '2026-12-01T00:00:00.000Z',
        },
      }
    }),
    cancelGroupBinding: vi.fn(async () => ({
      challengeId: '33333333-3333-4333-8333-333333333333',
      tenantId: 'tenant-a',
      appId: 'cli_shared_app',
      projectCode: 'proj-alpha',
      targetRevisionId: activeRev,
      authorizedSender: { provider: 'feishu', appId: 'cli_shared_app', tenantId: 'org_1', family: 'open_id', value: 'ou_1' },
      status: 'cancelled',
      expiresAt: '2026-12-01T00:05:00.000Z',
      capturedChatId: null,
      capturedAt: null,
      confirmedAt: null,
      createdAt: '2026-12-01T00:00:00.000Z',
    })),
  }

  const row: ImSnapshot = {
    channel: 'feishu',
    config: null,
    enabled: false,
    phase: 'off',
    error: null,
    secretConfigured: false,
  }
  const actions: ImSettingsActions = {
    pickDirectory: vi.fn(async () => null),
    list: vi.fn(async () => [row, { ...row, channel: 'dingtalk' }]),
    providers: vi.fn(async () => ['deepseek-official']),
    models: vi.fn(async () => ['deepseek-chat']),
    save: vi.fn(async () => row),
    test: vi.fn(async () => row),
    setEnabled: vi.fn(async () => row),
    beginPairing: vi.fn(async () => row),
    cancelPairing: vi.fn(async () => row),
    confirmPairing: vi.fn(async () => row),
    participantRoomStatus: vi.fn(async () => ({ configured: false })),
    cloud,
  }
  return { actions, cloud }
}

describe('Desktop IM Settings · ResidentPublishPanel user-accessible flow', () => {
  for (const dictionary of [en, zh]) {
    it(`walks through enrollment, preflight incompatibility & remediation, Linux validation, staging, activation, ownership transfer, and guided Feishu group binding in ${dictionary.nav}`, async () => {
      const { actions, cloud } = makeCloudFixture()
      const t = (key: ImLocaleKey) => dictionary[key]
      render(<ImSettings actions={actions} t={t} />)

      const panel = await screen.findByRole('article', { name: dictionary.cloudSectionTitle })
      const scope = within(panel)
      const clickWhenEnabled = async (name: string) => {
        const button = scope.getByRole('button', { name }) as HTMLButtonElement
        await waitFor(() => { expect(button.disabled).toBe(false) })
        fireEvent.click(button)
      }

      // 1. Enroll with bootstrap secret after async initial status confirms endpoint configuration.
      fireEvent.change(scope.getByLabelText(dictionary.cloudBootstrapSecret), { target: { value: 'bootstrap-1234567890' } })
      await clickWhenEnabled(dictionary.cloudEnroll)
      await waitFor(() => { expect(scope.getByText(dictionary.cloudStatusConnected)).toBeTruthy() })
      expect(cloud.enroll).toHaveBeenCalledTimes(1)

      // 2. Run desktop preflight before remediation -> surfaces LOCAL_DESKTOP_CONTROL incompatibility.
      fireEvent.change(scope.getByLabelText(dictionary.cloudWorkspaceDir), { target: { value: '/Users/pilot/project' } })
      await clickWhenEnabled(dictionary.cloudRunPreflight)
      await waitFor(() => { expect(scope.getByText(dictionary.cloudPreflightFailed)).toBeTruthy() })
      expect(panel.textContent).toContain('LOCAL_DESKTOP_CONTROL')

      // 3. Author enables strip local-only capabilities and re-runs preflight -> passes, then validates on Linux, stages, and activates!
      fireEvent.click(scope.getByLabelText(dictionary.cloudStripLocalOnly))
      await clickWhenEnabled(dictionary.cloudRunPreflight)
      await waitFor(() => { expect(scope.getByText(dictionary.cloudPreflightPassed)).toBeTruthy() })

      await clickWhenEnabled(dictionary.cloudValidateLinux)
      await waitFor(() => { expect(scope.getByText(dictionary.cloudLinuxValidationPassed)).toBeTruthy() })

      await clickWhenEnabled(dictionary.cloudStageRevision)
      await waitFor(() => { expect(scope.getByText('rev-1 (v1)')).toBeTruthy() })

      await clickWhenEnabled(dictionary.cloudActivateRevision)
      await waitFor(() => { expect(cloud.activate).toHaveBeenCalledTimes(1) })
      // Activate must NOT hardcode enableIngress: false so server preserves admission on republish while keeping first publish safe.
      expect(cloud.activate).toHaveBeenCalledWith({
        revisionId: 'rev-1',
        expectedActiveRevisionId: 'rev-0',
      })

      // 4. Local Feishu App ID conflict blocks group binding until explicit transfer stops local listener.
      expect(scope.getByText(dictionary.cloudApproversManifestNotice)).toBeTruthy()
      fireEvent.change(scope.getByLabelText(dictionary.cloudBindingAppId), { target: { value: 'cli_shared_app' } })
      fireEvent.change(scope.getByLabelText(dictionary.cloudBindingTenantId), { target: { value: 'org_1' } })
      fireEvent.change(scope.getByLabelText(dictionary.cloudBindingSenderId), { target: { value: 'ou_1' } })
      fireEvent.change(scope.getByLabelText(dictionary.cloudBindingBotOpenId), { target: { value: 'ou_bot_1' } })

      expect(scope.getByText(dictionary.cloudOwnershipLocalActive)).toBeTruthy()
      const beginBtn = scope.getByRole('button', { name: dictionary.cloudBeginGroupBinding })
      expect((beginBtn as HTMLButtonElement).disabled).toBe(true)

      await clickWhenEnabled(dictionary.cloudTransferOwnership)
      await waitFor(() => { expect(scope.getByText(dictionary.cloudOwnershipLocalStopped)).toBeTruthy() })

      // 5. Start group binding challenge, check capture, and confirm group route!
      await clickWhenEnabled(dictionary.cloudBeginGroupBinding)
      await waitFor(() => { expect(panel.textContent).toContain('OCTOPUS-GRP-ABCDEF-GHJKLM-NPQRST-UVWXYZ') })

      await clickWhenEnabled(dictionary.cloudPollGroupBinding)
      await waitFor(() => { expect(panel.textContent).toContain('oc_captured_group') })

      await clickWhenEnabled(dictionary.cloudConfirmGroupBinding)
      await waitFor(() => { expect(scope.getByText(dictionary.cloudBoundRoutesTitle)).toBeTruthy() })
      expect(panel.textContent).toContain('cli_shared_app / oc_captured_group')
      expect(scope.getByText(dictionary.cloudIngressPreservedNotice)).toBeTruthy()
      expect(scope.getByText(dictionary.cloudListenerActive)).toBeTruthy()

      // 6. Release cloud listener & return App ID to local Desktop cleanly from the Settings UI!
      await clickWhenEnabled(dictionary.cloudReleaseOwnership)
      await waitFor(() => { expect(cloud.releaseCloudOwnership).toHaveBeenCalledWith('cli_shared_app') })
      await waitFor(() => { expect(scope.getByText(dictionary.cloudReleaseSuccess)).toBeTruthy() })
      expect(scope.getByText(dictionary.cloudListenerStopped)).toBeTruthy()
      expect(panel.textContent).toContain(dictionary.cloudRouteDisabled)
    })
  }

  it('keeps Enroll disabled until async configured status resolves and succeeds once enabled', async () => {
    const { actions, cloud } = makeCloudFixture()
    const initialStatus = Promise.withResolvers<ResidentAdminStatus>()
    const originalGetStatus = cloud.getStatus
    let firstLoad = true
    cloud.getStatus = vi.fn((signal?: AbortSignal) => {
      if (firstLoad) {
        firstLoad = false
        return initialStatus.promise
      }
      return originalGetStatus(signal)
    })

    const t = (key: ImLocaleKey) => en[key]
    render(<ImSettings actions={actions} t={t} />)

    const panel = await screen.findByRole('article', { name: en.cloudSectionTitle })
    const scope = within(panel)
    fireEvent.change(scope.getByLabelText(en.cloudBootstrapSecret), { target: { value: 'bootstrap-1234567890' } })
    const enrollBtn = scope.getByRole('button', { name: en.cloudEnroll }) as HTMLButtonElement
    // Before async getStatus settles, Enroll MUST remain disabled even with a non-empty bootstrap secret.
    expect(enrollBtn.disabled).toBe(true)

    initialStatus.resolve(await originalGetStatus())
    await waitFor(() => { expect(enrollBtn.disabled).toBe(false) })
    fireEvent.click(enrollBtn)
    await waitFor(() => { expect(scope.getByText(en.cloudStatusConnected)).toBeTruthy() })
    expect(cloud.enroll).toHaveBeenCalledTimes(1)
  })
})
