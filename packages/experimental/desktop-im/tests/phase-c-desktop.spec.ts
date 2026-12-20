/**
 * Host-side Phase C verification for Desktop `CloudPublishStore` against a real TLS 1.3
 * `ResidentAdminTlsServer` (shared state with CLI, zero static Team Room config):
 * - `getCloudPhaseCReadiness` reflects qualified scheduler, standing teams, v4 workflows, and honest DingTalk feature states.
 * - `listCloudClarifications` & `answerCloudClarification` allow the exact authorized asker to answer & resume
 *   while rejecting unauthorized peers.
 * - `listCloudSchedules`, `getCloudSchedule`, and `listCloudScheduleOccurrences` expose shared tenant schedule & delivery state.
 * - `getCloudDingTalkStatus` exposes non-secret route config, verified participants, bound groups, and honest
 *   `pending_qualification` (attachments) / `desktop_fallback_only` (approval cards) states.
 */

import { execFileSync } from 'node:child_process'
import { createHash, X509Certificate } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import ScheduleService from '@deepseek-ai/dsh-schedule'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { SqliteStorageBackend } from '@deepseek-ai/dsh-storage-sqlite'
import {
  CloudClarificationStore,
  CloudDeploymentStore,
  CloudDingTalkStore,
  CloudScheduleService,
  RemoteResidentAdminClient,
  ResidentAdminTlsServer,
  SUPPORTED_CLOUD_WORKFLOWS,
  cloudClarificationsDomainSpec,
  cloudDeploymentDomainSpec,
  cloudDingTalkDomainSpec,
  cloudSchedulesDomainSpec,
  createLinuxCapabilityInventory,
  generateDeviceKeyPair,
  initAdminRegister,
  personKey,
  signDeviceProof,
  type AuthoredEmployeeProfileLike,
  type CloudPhaseCReadinessSnapshot,
  type VerifiedPerson,
} from '@deepseek-ai/dsh-experimental-im-feishu'
import { CloudPublishStore, type CloudPublishStoreOwner } from '../src/cloud-publish-store.ts'
import type { ImSnapshot } from '../src/schema.ts'

const ROUTE = { provider: 'deepseek-official', model: 'deepseek-flash' } as const
const APP_ID = 'cli_desk_phase_c'
const FEISHU_TENANT = 'org_desk_phase_c'

const ALICE: VerifiedPerson = {
  provider: 'feishu', appId: APP_ID, tenantId: FEISHU_TENANT, family: 'open_id', value: 'ou_desk_c_alice',
}
const DAVE: VerifiedPerson = {
  provider: 'feishu', appId: APP_ID, tenantId: FEISHU_TENANT, family: 'open_id', value: 'ou_desk_c_dave',
}

const EMPLOYEE: AuthoredEmployeeProfileLike = {
  id: 'emp-desk-phase-c',
  name: 'Desktop Phase C Specialist',
  responsibility: 'Handle Phase C clarifications and schedules.',
  instructions: 'Cite approved files only.',
  revision: 1,
  defaultModel: ROUTE,
  capabilities: { allowedTools: ['read', 'write', 'edit', 'ask_user_question'] },
}

const EMPTY_IM_SNAPSHOT: ImSnapshot = {
  channel: 'feishu',
  enabled: false,
  phase: 'off',
  secretConfigured: false,
  config: null,
  error: null,
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.().catch(() => undefined)
  }
})

async function generateCert(dir: string) {
  const certPath = join(dir, 'server.crt')
  const keyPath = join(dir, 'server.key')
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-keyout', keyPath, '-out', certPath, '-days', '1', '-nodes',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost',
  ], { stdio: 'pipe' })
  const certPem = await readFile(certPath, 'utf8')
  const sha256 = createHash('sha256').update(new X509Certificate(certPem).raw).digest('hex')
  return { certPath, keyPath, certPem, sha256 }
}

function makeOwner(initialToken?: string, initialKey?: string): CloudPublishStoreOwner {
  let orgDeviceToken: string | undefined = initialToken
  let adminToken: string | undefined
  let deviceKey: string | undefined = initialKey
  let pendingKey: string | undefined
  return {
    getAdminToken: () => Promise.resolve(adminToken),
    setAdminToken: (t) => { adminToken = t; return Promise.resolve() },
    clearAdminToken: () => { adminToken = undefined; return Promise.resolve() },
    getOrgDeviceToken: () => Promise.resolve(orgDeviceToken),
    setOrgDeviceToken: (t) => { orgDeviceToken = t; return Promise.resolve() },
    clearOrgDeviceToken: () => { orgDeviceToken = undefined; return Promise.resolve() },
    getOrgDevicePrivateKey: () => Promise.resolve(deviceKey),
    setOrgDevicePrivateKey: (k) => { deviceKey = k; return Promise.resolve() },
    clearOrgDevicePrivateKey: () => { deviceKey = undefined; return Promise.resolve() },
    getPendingEnrollmentPrivateKey: () => Promise.resolve(pendingKey),
    setPendingEnrollmentPrivateKey: (k) => { pendingKey = k; return Promise.resolve() },
    clearPendingEnrollmentPrivateKey: () => { pendingKey = undefined; return Promise.resolve() },
    getAssistants: () => ({
      listProfiles: () => Promise.resolve([EMPLOYEE]),
      getProfile: id => Promise.resolve(id === EMPLOYEE.id ? EMPLOYEE : undefined),
      listTeams: () => Promise.resolve([]),
      getTeam: () => Promise.resolve(undefined),
      listSeats: () => Promise.resolve([]),
    }),
    listLocalProviders: () => ['deepseek-official'],
    getLocalFeishuSnapshot: () => Promise.resolve(EMPTY_IM_SNAPSHOT),
    disableLocalFeishu: () => Promise.resolve(EMPTY_IM_SNAPSHOT),
    cancelLocalFeishuPairing: () => Promise.resolve(EMPTY_IM_SNAPSHOT),
  }
}

describe('Phase C Desktop Host CloudPublishStore integration', () => {
  it('exposes truthful Phase C readiness, clarification answer/isolation, schedules, and DingTalk org status over TLS 1.3', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-phase-c-desk-host-')))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const stateDir = join(root, 'state')
    const publishRoot = join(root, 'publish')
    const aliceStoreDir = join(root, 'desk-alice')
    const daveStoreDir = join(root, 'desk-dave')
    await Promise.all([
      mkdir(stateDir, { recursive: true, mode: 0o700 }),
      mkdir(publishRoot, { recursive: true, mode: 0o700 }),
      mkdir(aliceStoreDir, { recursive: true, mode: 0o700 }),
      mkdir(daveStoreDir, { recursive: true, mode: 0o700 }),
    ])

    const registerPath = join(root, 'admin-register.json')
    await initAdminRegister({
      registerPath,
      tenantId: 'tenant-desk-c',
      organizationName: 'Desktop Phase C Org',
      firstAdmin: {
        memberId: 'carol-admin',
        displayName: 'Carol Admin',
        sshPrincipal: 'carol-admin@host',
        authorizedProjects: ['proj-c'],
      },
      hostActor: 'test-setup',
    })

    const ctx = new Context()
    new Storage(ctx)
    const backend = new SqliteStorageBackend({ path: join(stateDir, 'cloud.sqlite'), journalMode: 'wal' })
    const unregisterBackend = ctx.storage.backend.register('sqlite:desk-phase-c', backend)
    const domains = new DomainFacility(ctx, { backend: 'sqlite:desk-phase-c', routes: {} })
    ctx.provide('storageDomain', domains)
    cleanups.push(async () => {
      unregisterBackend()
      await backend.close()
      await ctx.fiber.dispose()
    })

    const inventory = createLinuxCapabilityInventory({
      runtimeVersion: '0.2.1-alpha.1',
      tenantId: 'tenant-desk-c',
      installedTools: ['ask_user_question', 'read', 'write', 'edit', 'project_material_search', 'save_task_deliverable'],
      installedSkills: [],
      supportedStandingTeams: ['document'],
      workflowsQualified: true,
      availableModelRoutes: [ROUTE],
      provisionedModelCredentialRefs: ['cred-deepseek-prod'],
      authorizedProjects: ['proj-c'],
    })

    const deployStore = await CloudDeploymentStore.open({
      domain: await domains.open(cloudDeploymentDomainSpec),
      stateDirectory: stateDir,
      publishRoot,
      adminRegisterPath: registerPath,
      organizationName: 'Desktop Phase C Org',
      getInventory: () => inventory,
      initialSeed: { projectCode: 'proj-c', ingressEnabled: true },
      ingressCoordinator: {
        prepareRoute: async cmd => ({ prepared: true, generation: cmd.generation }),
        commitRoute: async cmd => ({ committed: true, activeGeneration: cmd.generation }),
        inspectRequest: async () => ({ prepared: false, committed: false }),
        inspectListenerStatus: async () => ({
          configuredAppId: APP_ID,
          botOpenId: 'ou_bot_desk_c',
          websocketState: 'connected',
          listenerState: 'active',
          activeIngressEnabled: true,
          activeGroupRouteChatId: null,
          releasedApps: {},
        }),
        activateParticipantDmBinding: async cmd => ({ status: 'activated', bindingKey: `${cmd.appId}:${cmd.dmChatId}:${cmd.senderId}` }),
        revokeParticipantDmBinding: async () => ({ revoked: true }),
      },
    })

    const clarStore = new CloudClarificationStore(await domains.open(cloudClarificationsDomainSpec))
    const schedSvc = new ScheduleService(ctx, {})
    const cloudSched = new CloudScheduleService(await domains.open(cloudSchedulesDomainSpec), schedSvc, {
      tenantId: 'tenant-desk-c',
      isProjectAuthorized: () => true,
      activeEmployeeId: () => EMPLOYEE.id,
      checkRecipientLiveAuthorization: () => ({ allowed: true, revisionId: 'rev-1', generation: 1 }),
      executeScheduledRun: async () => ({ taskId: 'task-sched-1', sessionId: 'sess-sched-1', replyText: 'Scheduled brief ok' }),
      sendOutboundMessage: async () => ({ kind: 'sent', messageId: 'om_desk_sched_1' }),
    })
    await cloudSched.reconcileStartup()
    cleanups.push(async () => { await cloudSched.close() })

    const dtStore = new CloudDingTalkStore(
      await domains.open(cloudDingTalkDomainSpec),
      'tenant-desk-c',
      () => 'Desktop Phase C Org',
      () => true,
    )
    await dtStore.configureRoute({
      clientId: 'ding_desk_c',
      corpId: 'corp_desk_c',
      enabled: true,
      allowGroupOriginalReply: false,
      proactiveDeliveryQualified: false,
    }, 'carol-admin')

    const savedClar = await clarStore.createPending({
      tenantId: 'tenant-desk-c',
      projectCode: 'proj-c',
      taskId: 'task-desk-clar-1',
      deliveryKey: 'dk-desk-clar-1',
      sessionId: 'sess-desk-clar-1',
      employeeId: EMPLOYEE.id,
      revisionId: 'rev-1',
      generation: 1,
      channel: 'feishu',
      appId: APP_ID,
      enterpriseId: FEISHU_TENANT,
      chatId: 'oc_dm_alice',
      chatType: 'p2p',
      askerPersonKey: personKey(ALICE),
      askerMemberId: 'alice-member',
      callId: 'call_desk_1',
      questionText: '请确认本次桌面端续答对应的监测站点？',
    })

    const schedRule = await cloudSched.createSchedule({
      projectCode: 'proj-c',
      title: '桌面端共享定时巡查',
      prompt: '汇总巡查',
      timing: { kind: 'cron', cron: { expression: '0 9 * * *', time_zone: 'UTC' } },
      clientTimeZone: 'UTC',
      recipient: {
        channel: 'feishu',
        appId: APP_ID,
        enterpriseId: FEISHU_TENANT,
        personKey: personKey(ALICE),
        memberId: 'alice-member',
        destinationChatId: 'oc_dm_alice',
        destinationType: 'p2p',
      },
      stopCondition: { maxRuns: 5, endAt: null, stopOnFailure: false },
    }, 'carol-admin')
    await cloudSched.triggerNow(schedRule.scheduleRuleId, '2026-12-15T09:00:00.000Z')

    const readinessSnapshot: CloudPhaseCReadinessSnapshot = {
      version: 1,
      tenantId: 'tenant-desk-c',
      scheduling: {
        mounted: true,
        qualified: true,
        dispatcherId: 'im-cloud-published-scheduled',
        activeScheduleCount: 1,
        uncertainOccurrenceCount: 0,
      },
      standingTeams: {
        provisionerMounted: true,
        toolsMounted: true,
        qualified: true,
        supportedTeams: ['document'],
      },
      workflows: {
        mounted: true,
        qualified: true,
        supportedWorkflows: [...SUPPORTED_CLOUD_WORKFLOWS],
      },
      channels: {
        feishu: {
          configured: true,
          listenerState: 'active',
          textDmQualified: true,
          groupReplyQualified: true,
          proactiveDeliveryQualified: true,
          attachmentsQualified: true,
          approvalCardsQualified: true,
        },
        dingtalk: {
          configured: true,
          clientId: 'ding_desk_c',
          corpId: 'corp_desk_c',
          listenerState: 'active',
          textDmQualified: true,
          groupOriginalReplyQualified: false,
          proactiveDeliveryQualified: false,
          attachmentsStatus: 'pending_qualification',
          approvalCardsStatus: 'desktop_fallback_only',
          activeParticipantCount: 0,
          boundGroupCount: 0,
        },
      },
      activeTarget: {
        revisionId: 'rev-1',
        generation: 1,
        sourceKind: 'employee',
        dispatchKind: 'agent',
        targetId: EMPLOYEE.id,
        targetName: EMPLOYEE.name,
        workflowId: null,
        workflowVersion: null,
      },
    }

    const cert = await generateCert(root)
    const server = new ResidentAdminTlsServer(
      { host: '127.0.0.1', port: 0, certPath: cert.certPath, keyPath: cert.keyPath },
      deployStore,
      Date.now,
      undefined,
      undefined,
      {
        getPhaseCReadiness: async () => readinessSnapshot,
        listClarifications: (device, filter) => clarStore.listClarifications(filter).filter(
          c => c.askerMemberId === device.memberId || device.role === 'admin',
        ),
        answerClarification: async (device, input) => {
          const accepted = await clarStore.acceptAnswer({
            clarificationId: input.clarificationId,
            answerText: input.answerText,
            answerDeliveryKey: `desk-answer:${device.memberId}:${input.clarificationId}`,
            resumedRequestId: `req-desk:${input.clarificationId}`,
            memberId: device.memberId,
            verifyLiveGrant: () => ({ allowed: true }),
          })
          return {
            clarification: accepted.record,
            replayed: accepted.replayed,
            resumedDeliveryKey: accepted.record.deliveryKey,
            taskId: accepted.record.taskId,
            sessionId: accepted.record.sessionId,
            executionStatus: 'completed',
            resultText: `Resumed for ${input.answerText}`,
          }
        },
        listSchedules: (_dev, filter) => cloudSched.listSchedules(filter),
        getSchedule: (_dev, id) => {
          const found = cloudSched.getSchedule(id)
          if (!found) throw new Error(`Schedule '${id}' not found`)
          return found
        },
        listScheduleOccurrences: (_dev, filter) => cloudSched.listOccurrences(filter),
        getDingTalkStatus: async () => ({
          routeConfig: dtStore.getRouteConfig(),
          listenerState: 'active',
          proactiveQualified: false,
          participants: dtStore.listParticipantGrants(),
          groupRoutes: dtStore.listGroupRoutes(),
        }),
      },
    )
    const addr = await server.listen()
    cleanups.push(() => server.close())
    const endpointUrl = `https://127.0.0.1:${addr.port}`

    const adminClient = new RemoteResidentAdminClient({
      endpointUrl,
      caCertPem: cert.certPem,
      serverCertSha256: cert.sha256,
    })

    // Enroll Carol (admin)
    const carolKeys = generateDeviceKeyPair()
    const carolBegin = await adminClient.beginFirstAdminEnrollment({
      memberId: 'carol-admin',
      deviceLabel: 'Carol Mac',
      publicKeyPem: carolKeys.publicKeyPem,
    })
    await deployStore.verifySshChallenge({
      tenantId: 'tenant-desk-c',
      challengeId: carolBegin.challengeId,
      nonce: carolBegin.nonce,
      memberId: 'carol-admin',
      deviceId: carolBegin.deviceId,
      publicKeyFingerprint: carolKeys.publicKeyFingerprint,
      verifiedSshPrincipal: 'carol-admin@host',
      sshKeyKind: 'admin_personal',
    })
    const carolDone = await adminClient.completeFirstAdminEnrollment({
      enrollmentId: carolBegin.enrollmentId,
      challengeId: carolBegin.challengeId,
      signatureBase64: signDeviceProof(carolKeys.privateKeyPem, carolBegin.proofChallenge),
    })

    const enrollDesktopStore = async (dir: string, memberId: string, displayName: string, person: VerifiedPerson) => {
      const invite = await adminClient.createInvitation(carolDone.adminSession.sessionToken, {
        intendedMemberId: memberId,
        intendedDisplayName: displayName,
        authorizedProjects: ['proj-c'],
        intendedFeishuPerson: person,
      })
      const deskStore = new CloudPublishStore(dir, makeOwner())
      await deskStore.load()
      cleanups.push(() => deskStore.close())
      const claimed = await deskStore.claimCloudInvite({
        endpointUrl,
        caCertPem: cert.certPem,
        serverCertSha256: cert.sha256,
        inviteCode: invite.inviteCode,
        deviceLabel: `${memberId}-desktop`,
      })
      await adminClient.confirmMemberEnrollment(carolDone.adminSession.sessionToken, {
        enrollmentId: claimed.enrollment.enrollmentId,
        verificationCode: claimed.enrollment.verificationCode,
      })
      await deskStore.completeCloudInvite(claimed.enrollment.enrollmentId)
      return deskStore
    }

    const aliceDesk = await enrollDesktopStore(aliceStoreDir, 'alice-member', 'Alice Member', ALICE)
    const daveDesk = await enrollDesktopStore(daveStoreDir, 'dave-member', 'Dave Member', DAVE)

    // 1. Truthful Phase C readiness
    const readiness = await aliceDesk.getCloudPhaseCReadiness()
    expect(readiness?.scheduling.qualified).toBe(true)
    expect(readiness?.standingTeams.qualified).toBe(true)
    expect(readiness?.workflows.qualified).toBe(true)
    expect(readiness?.channels.dingtalk.attachmentsStatus).toBe('pending_qualification')
    expect(readiness?.channels.dingtalk.approvalCardsStatus).toBe('desktop_fallback_only')

    // 2. Shared schedules & occurrences
    const schedList = await aliceDesk.listCloudSchedules()
    expect(schedList).toHaveLength(1)
    expect(schedList[0]?.scheduleRuleId).toBe(schedRule.scheduleRuleId)
    const schedDetail = await aliceDesk.getCloudSchedule(schedRule.scheduleRuleId)
    expect(schedDetail.occurrences).toHaveLength(1)
    expect(schedDetail.occurrences[0]?.deliveryStatus).toBe('sent')
    const occList = await aliceDesk.listCloudScheduleOccurrences({ scheduleRuleId: schedRule.scheduleRuleId })
    expect(occList).toHaveLength(1)

    // 3. DingTalk non-secret status
    const dtStatus = await aliceDesk.getCloudDingTalkStatus()
    expect(dtStatus.routeConfig?.clientId).toBe('ding_desk_c')
    expect(dtStatus.routeConfig?.attachmentsStatus).toBe('pending_qualification')
    expect(dtStatus.routeConfig?.approvalCardsStatus).toBe('desktop_fallback_only')

    // 4. Clarifications: Dave cannot see or answer Alice's saved question; Alice answers and resumes cleanly!
    expect(await daveDesk.listCloudClarifications({ state: 'pending' })).toHaveLength(0)
    await expect(daveDesk.answerCloudClarification({
      clarificationId: savedClar.clarificationId,
      answerText: 'Spoofed answer',
    })).rejects.toThrow()

    const aliceClars = await aliceDesk.listCloudClarifications({ state: 'pending' })
    expect(aliceClars.map(c => c.clarificationId)).toEqual([savedClar.clarificationId])
    const answered = await aliceDesk.answerCloudClarification({
      clarificationId: savedClar.clarificationId,
      answerText: '清河北段一号站点',
    })
    expect(answered.clarification.state).toBe('answered')
    expect(answered.replayed).toBe(false)
    expect(answered.taskId).toBe('task-desk-clar-1')
    expect(answered.resultText).toContain('清河北段一号站点')

    // F3-R1: Exact normalized matching retry succeeds idempotently; differing repeat answer fails with 409 TASK_ADMISSION_DUPLICATE!
    const matchingRetry = await aliceDesk.answerCloudClarification({
      clarificationId: savedClar.clarificationId,
      answerText: '  清河北段一号站点  ',
    })
    expect(matchingRetry.replayed).toBe(true)
    expect(matchingRetry.clarification.answerText).toBe('清河北段一号站点')

    await expect(aliceDesk.answerCloudClarification({
      clarificationId: savedClar.clarificationId,
      answerText: '清河南段二号冲突答案',
    })).rejects.toThrow(/TASK_ADMISSION_DUPLICATE/)
    const persistedAfterConflict = await aliceDesk.listCloudClarifications({ state: 'answered' })
    expect(persistedAfterConflict.find(c => c.clarificationId === savedClar.clarificationId)?.answerText).toBe('清河北段一号站点')
  })
})
