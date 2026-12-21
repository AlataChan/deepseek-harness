/**
 * Blocker 4 regression tests:
 * - Removing a schedule creator / org member revokes linked DingTalk participant grants durably,
 *   aborts in-flight scheduled runs addressed to that member even when `recipient.memberId === null`
 *   (as created by Desktop UI), and blocks subsequent scheduled deliveries even when `memberId === null`.
 * - Creator-independent project schedules targeting other authorized recipients remain active and
 *   execute cleanly under the project's dedicated agent execution identity.
 * - Device revocation across all of a member's enrolled devices aborts in-flight deliveries and blocks
 *   future deliveries even when `recipient.memberId === null`.
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import ScheduleService from '@deepseek-ai/dsh-schedule'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { SqliteStorageBackend } from '@deepseek-ai/dsh-storage-sqlite'
import {
  CloudDeploymentStore,
  CloudDingTalkStore,
  CloudScheduleService,
  PRIVATE_PILOT_TOOLS,
  PROJECT_PLAN_QUERY_TOOL,
  V6_CLOUD_RELEASE_MANIFEST_VERSIONS,
  cloudDeploymentDomainSpec,
  cloudDingTalkDomainSpec,
  cloudSchedulesDomainSpec,
  createLinuxCapabilityInventory,
  deriveCloudReleaseFromLocalAuthoring,
  dingTalkPersonKey,
  generateDeviceKeyPair,
  initAdminRegister,
  personKey,
  signDeviceProof,
  type CloudScheduleRecord,
  type CloudScheduleRecipient,
  type VerifiedPerson,
} from '../src/index.ts'

const DINGTALK_CLIENT_ID = 'ding_b4_client'
const DINGTALK_CORP_ID = 'corp_b4_org'
const FEISHU_APP_ID = 'cli_b4_feishu'
const FEISHU_TENANT_ID = 'org_b4_feishu'

const ALICE_FEISHU: VerifiedPerson = {
  provider: 'feishu',
  appId: FEISHU_APP_ID,
  tenantId: FEISHU_TENANT_ID,
  family: 'open_id',
  value: 'ou_b4_alice',
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.().catch(() => undefined)
  }
})

async function createSqliteStorage(dbPath: string, keyPrefix: string) {
  const ctx = new Context()
  await ctx.plugin(Storage)
  const sqlite = new SqliteStorageBackend({ path: dbPath, journalMode: 'wal' })
  const backendKey = `sqlite:${keyPrefix}`
  const unregister = ctx.storage.backend.register(backendKey, sqlite)
  const domains = new DomainFacility(ctx, { backend: backendKey, routes: {} })
  ctx.provide('storageDomain', domains)
  const scheduleService = new ScheduleService(ctx, {})
  const close = async () => {
    await domains.closeAll().catch(() => undefined)
    await sqlite.close().catch(() => undefined)
    unregister()
    await ctx.fiber.dispose().catch(() => undefined)
  }
  cleanups.push(close)
  return { ctx, domains, scheduleService, close }
}

describe('P2 Blocker 4: DingTalk recipient removal, null memberId in-flight abort, and creator-independent schedules', () => {
  it('revokes DingTalk grants on member removal, aborts in-flight null-memberId DingTalk run, blocks future deliveries, and keeps creator-independent schedules intact', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-p2-blocker4-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const dbPath = join(root, 'tenant.sqlite')
    const publishRoot = join(root, 'publish')
    const empSrc = join(root, 'emp-src')
    await mkdir(publishRoot, { recursive: true, mode: 0o700 })
    await mkdir(empSrc, { recursive: true, mode: 0o700 })
    await writeFile(join(empSrc, 'guidelines.md'), '# Blocker 4 Guidelines\n', 'utf8')

    const nowMs = Date.parse('2026-12-20T16:00:00.000Z')
    const nowFn = () => nowMs
    const nowDate = () => new Date(nowMs)

    const registerPath = join(root, 'admin-register.json')
    await initAdminRegister({
      registerPath,
      tenantId: 'tenant-b4',
      organizationName: 'Blocker 4 Org',
      firstAdmin: {
        memberId: 'host-admin',
        displayName: 'Host Admin',
        sshPrincipal: 'host-admin@linux',
        authorizedProjects: ['proj-alpha'],
      },
      hostActor: 'it-root',
    })

    const storage = await createSqliteStorage(dbPath, 'b4')
    const deployDomain = await storage.domains.open(cloudDeploymentDomainSpec)
    const dtDomain = await storage.domains.open(cloudDingTalkDomainSpec)
    const schedDomain = await storage.domains.open(cloudSchedulesDomainSpec)

    const inventory = createLinuxCapabilityInventory({
      tenantId: 'tenant-b4',
      installedTools: [...PRIVATE_PILOT_TOOLS, PROJECT_PLAN_QUERY_TOOL],
      authorizedProjects: ['proj-alpha'],
      availableModelRoutes: [{ provider: 'deepseek-official', model: 'deepseek-v4-flash' }],
      provisionedModelCredentialRefs: ['deepseek-official:default'],
      manifestVersions: V6_CLOUD_RELEASE_MANIFEST_VERSIONS,
      projectsQualified: true,
    })

    const deployStore = await CloudDeploymentStore.open({
      domain: deployDomain,
      stateDirectory: root,
      publishRoot,
      adminRegisterPath: registerPath,
      getInventory: () => inventory,
      initialSeed: { projectCode: 'proj-alpha' },
      now: nowFn,
    })
    const dtStore = new CloudDingTalkStore(
      dtDomain,
      'tenant-b4',
      () => 'Blocker 4 Org',
      p => p === 'proj-alpha',
      { now: nowDate },
    )
    await dtStore.configureRoute({
      clientId: DINGTALK_CLIENT_ID,
      corpId: DINGTALK_CORP_ID,
      enabled: true,
      allowGroupOriginalReply: true,
      proactiveDeliveryQualified: true,
    }, 'host-admin')

    // Enroll host admin, creator/manager Alice, and remaining member Bob.
    const adminKeys = generateDeviceKeyPair()
    const admBegin = await deployStore.beginFirstAdminEnrollment({
      memberId: 'host-admin',
      deviceLabel: 'Admin Box',
      publicKeyPem: adminKeys.publicKeyPem,
    })
    await deployStore.verifySshChallenge({
      challengeId: admBegin.challengeId,
      tenantId: 'tenant-b4',
      memberId: 'host-admin',
      deviceId: admBegin.deviceId,
      publicKeyFingerprint: admBegin.publicKeyFingerprint,
      nonce: admBegin.nonce,
      verifiedSshPrincipal: 'host-admin@linux',
      sshKeyKind: 'admin_personal',
    })
    const admDone = await deployStore.completeFirstAdminEnrollment({
      enrollmentId: admBegin.enrollmentId,
      challengeId: admBegin.challengeId,
      signatureBase64: signDeviceProof(adminKeys.privateKeyPem, admBegin.proofChallenge),
    })
    const adminActor = deployStore.authenticateAdminSessionToken(admDone.adminSession.sessionToken)

    const enrollMember = async (memberId: string, displayName: string, feishuPerson?: VerifiedPerson) => {
      const keys = generateDeviceKeyPair()
      const inv = await deployStore.createInvitation(adminActor, {
        intendedMemberId: memberId,
        intendedDisplayName: displayName,
        authorizedProjects: ['proj-alpha'],
        ...(feishuPerson !== undefined ? { intendedFeishuPerson: feishuPerson } : {}),
      })
      const claimed = await deployStore.claimInvitation({
        inviteCode: inv.inviteCode,
        deviceLabel: `${displayName} Device`,
        publicKeyPem: keys.publicKeyPem,
      })
      await deployStore.confirmMemberEnrollment(adminActor, {
        enrollmentId: claimed.enrollmentId,
        verificationCode: claimed.verificationCode,
      })
      const completed = await deployStore.completeMemberEnrollment({
        enrollmentId: claimed.enrollmentId,
        signatureBase64: signDeviceProof(keys.privateKeyPem, claimed.proofChallenge),
      })
      return { device: deployStore.authenticateDeviceToken(completed.deviceToken), deviceId: claimed.deviceId }
    }

    const alice = await enrollMember('mgr-alice', 'Alice Manager', ALICE_FEISHU)
    const bob = await enrollMember('member-bob', 'Bob Member')
    await deployStore.setProjectManager(adminActor, {
      projectCode: 'proj-alpha',
      memberId: 'mgr-alice',
      designated: true,
    })

    // Publish an active v6 employee revision for proj-alpha.
    const derived = await deriveCloudReleaseFromLocalAuthoring({
      source: {
        kind: 'employee',
        profile: {
          id: 'emp-b4',
          name: 'Blocker4 Emp',
          responsibility: 'Scheduled digest',
          instructions: 'Summarize project alpha.',
          defaultModel: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
          capabilities: { allowedTools: [...PRIVATE_PILOT_TOOLS] },
          revision: 1,
        },
      },
      workspaceDir: empSrc,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      tenantId: 'tenant-b4',
      projectCode: 'proj-alpha',
      defaultModelRoute: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
      defaultModelCredentialRef: 'deepseek-official:default',
      inventory,
    })
    const sub = await deployStore.submitPublicationRequest(alice.device, {
      submissionRequestId: 'sub-b4-1',
      manifest: derived.manifest,
      files: [...derived.files.entries()].map(([relativePath, content]) => ({ relativePath, content })),
      audienceScope: 'project_members',
    })
    await deployStore.decidePublicationRequest(adminActor, {
      requestId: sub.request.requestId,
      decision: 'approve',
      expectedCandidateRevisionId: sub.request.candidateRevisionId,
      expectedManifestDigest: sub.request.manifestDigest,
      expectedAudienceDigest: sub.request.requestedAudienceDigest,
      expectedAudienceScope: 'project_members',
      autoActivate: true,
    })

    // Verify DingTalk 1:1 DM grants for both Alice and Bob.
    const verifyDtMember = async (memberId: string, senderId: string, conversationId: string) => {
      const ch = await dtStore.beginMemberChallenge({
        projectCode: 'proj-alpha',
        memberId,
        label: memberId,
      }, 'host-admin')
      await dtStore.captureMemberChallenge({
        clientId: DINGTALK_CLIENT_ID,
        corpId: DINGTALK_CORP_ID,
        conversationId,
        chatType: 'p2p',
        senderId,
        text: ch.verificationCode,
        eventId: `ev-${senderId}`,
      })
      return dtStore.confirmMemberChallenge(ch.challenge.challengeId, 'host-admin')
    }
    const aliceDt = await verifyDtMember('mgr-alice', 'dt_alice', 'cid_dm_alice')
    const bobDt = await verifyDtMember('member-bob', 'dt_bob', 'cid_dm_bob')

    // Wire exact runtime-plugin authorization + revocation hooks.
    const sentMessages: Array<{ dispatchId: string | undefined; chatId: string; text: string }> = []
    let releaseAliceRun!: () => void
    let aliceRunStarted!: () => void
    const aliceRunStartedPromise = new Promise<void>((r) => { aliceRunStarted = r })
    let aliceAbortedInFlight = false
    let holdAliceRun = true

    const checkRecipientLiveAuthorization = (
      schedule: CloudScheduleRecord,
      options?: { readonly recipientOverride?: CloudScheduleRecipient | undefined },
    ) => {
      const eff = options?.recipientOverride ?? schedule.recipient
      const rev = deployStore.currentActiveRevision()
      const checkMember = (memberId: string): string | null => {
        const active = deployStore.listActiveOrgMembers().find(
          m => m.memberId === memberId && m.authorizedProjects.includes(schedule.projectCode),
        )
        if (!active) return `Member '${memberId}' removed`
        const devs = deployStore.listOrgDevicesForMember(active.memberId)
        if (devs.length > 0 && devs.every(d => d.status !== 'active')) return `Devices revoked for '${memberId}'`
        return null
      }
      if (eff.memberId !== null) {
        const err = checkMember(eff.memberId)
        if (err) return { allowed: false as const, reason: err }
      }
      if (eff.channel === 'dingtalk') {
        const dtGrant = dtStore.findActiveGrantByPersonKey(schedule.projectCode, eff.personKey)
        if (!dtGrant || dtGrant.conversationId !== eff.destinationChatId) {
          return { allowed: false as const, reason: 'DingTalk grant missing or revoked' }
        }
        if (dtGrant.memberId !== null) {
          const err = checkMember(dtGrant.memberId)
          if (err) return { allowed: false as const, reason: err }
        }
        return { allowed: true as const, revisionId: rev.revisionId, generation: deployStore.currentActiveState().generation }
      }
      return { allowed: true as const, revisionId: rev.revisionId, generation: deployStore.currentActiveState().generation }
    }

    const schedSvc = new CloudScheduleService(
      schedDomain,
      storage.scheduleService,
      {
        tenantId: 'tenant-b4',
        isProjectAuthorized: p => p === 'proj-alpha',
        activeEmployeeId: () => 'emp-b4',
        resolveProjectTargetId: () => 'emp-b4',
        resolveRecipientMemberId: (projectCode, recipient) => {
          if (recipient.memberId !== null) return recipient.memberId
          if (recipient.channel === 'dingtalk') {
            return dtStore.listParticipantGrants({ projectCode })
              .find(g => g.personKey === recipient.personKey && g.memberId !== null)?.memberId ?? null
          }
          return null
        },
        checkRecipientLiveAuthorization,
        executeScheduledRun: async ({ schedule, occurrenceKey, signal }) => {
          if (schedule.dispatchId === 'alice-dt-null-member' && holdAliceRun) {
            aliceRunStarted()
            await new Promise<void>((resolve, reject) => {
              releaseAliceRun = resolve
              if (signal?.aborted) {
                aliceAbortedInFlight = true
                reject(new Error('ABORTED_IN_FLIGHT'))
                return
              }
              signal?.addEventListener('abort', () => {
                aliceAbortedInFlight = true
                reject(new Error('ABORTED_IN_FLIGHT'))
              }, { once: true })
            })
          }
          return { taskId: occurrenceKey, sessionId: `sess-${occurrenceKey}`, replyText: `Digest for ${schedule.dispatchId}`, stepsUsed: 1, tokensUsed: 40 }
        },
        sendOutboundMessage: async ({ schedule, text }) => {
          sentMessages.push({ dispatchId: schedule.dispatchId, chatId: schedule.recipient.destinationChatId, text })
          return { kind: 'sent', messageId: `msg-${sentMessages.length}` }
        },
      },
      { now: nowDate, sqlitePath: dbPath, projectDispatcherEnabled: true },
    )
    await schedSvc.reconcileStartup()
    cleanups.push(() => schedSvc.close())

    // Mirror runtime-plugin.ts async revocation listener (awaited inside CloudDeploymentStore.removeMemberAsAdmin!).
    const unregListener = deployStore.registerRevocationListener(async (event) => {
      if (event.kind === 'member_removed') {
        await dtStore.revokeParticipantGrantsForMember(
          event.memberId,
          event.actorMemberId ?? 'admin',
          event.reason ? `member_removed: ${event.reason}` : 'member_removed',
        )
      }
      await schedSvc.handleLiveRevocation(event)
    })
    cleanups.push(async () => { unregListener() })

    await schedSvc.setTenantCeilings({
      projectSchedulingEnabled: true,
      minIntervalSeconds: 60,
      allowedChannels: ['feishu', 'dingtalk'],
    }, 'host-admin')
    const identity = await schedSvc.provisionProjectIdentity({
      projectCode: 'proj-alpha',
      displayName: 'Alpha Agent',
      allowedTools: [PROJECT_PLAN_QUERY_TOOL],
      allowedChannels: ['feishu', 'dingtalk'],
      allowedTargetIds: ['emp-b4'],
      delegationTtlMs: 86_400_000,
    }, 'host-admin')

    // Alice creates TWO Desktop-style DingTalk schedules with `recipient.memberId: null`!
    const schedForAlice = await schedSvc.createProjectSchedule({
      projectCode: 'proj-alpha',
      dispatchId: 'alice-dt-null-member',
      title: 'Alice DingTalk Digest (null memberId)',
      prompt: 'Digest for Alice',
      timing: { kind: 'every', every_seconds: 120 },
      clientTimeZone: 'UTC',
      recipient: {
        channel: 'dingtalk',
        appId: DINGTALK_CLIENT_ID,
        enterpriseId: DINGTALK_CORP_ID,
        personKey: dingTalkPersonKey(DINGTALK_CLIENT_ID, DINGTALK_CORP_ID, 'dt_alice'),
        memberId: null,
        destinationChatId: 'cid_dm_alice',
        destinationType: 'p2p',
      },
    }, 'mgr-alice')

    const schedForBob = await schedSvc.createProjectSchedule({
      projectCode: 'proj-alpha',
      dispatchId: 'bob-dt-null-member',
      title: 'Bob DingTalk Digest (created by Alice, null memberId)',
      prompt: 'Digest for Bob',
      timing: { kind: 'every', every_seconds: 120 },
      clientTimeZone: 'UTC',
      recipient: {
        channel: 'dingtalk',
        appId: DINGTALK_CLIENT_ID,
        enterpriseId: DINGTALK_CORP_ID,
        personKey: dingTalkPersonKey(DINGTALK_CLIENT_ID, DINGTALK_CORP_ID, 'dt_bob'),
        memberId: null,
        destinationChatId: 'cid_dm_bob',
        destinationType: 'p2p',
      },
    }, 'mgr-alice')
    expect(schedForBob.executionIdentityId).toBe(identity.identityId)

    // Start in-flight execution targeting Alice (memberId === null), then remove Alice mid-flight!
    const inFlightPromise = schedSvc.triggerProjectScheduleNow(
      schedForAlice.scheduleRuleId,
      'proj-alpha',
      '2026-12-20T16:05:00.000Z',
    )
    await aliceRunStartedPromise

    await deployStore.removeMemberAsAdmin(adminActor, 'mgr-alice', 'left_organization')
    const inFlightResult = await inFlightPromise
    if (releaseAliceRun) releaseAliceRun()

    // 1. Alice's DingTalk grant MUST be durably revoked, while Bob's stays active!
    const aliceGrantAfter = dtStore.listParticipantGrants({ projectCode: 'proj-alpha' })
      .find(g => g.grantId === aliceDt.grant.grantId)
    expect(aliceGrantAfter?.status).toBe('revoked')
    expect(aliceGrantAfter?.revokedReason).toContain('member_removed')
    expect(dtStore.findActiveGrantByPersonKey('proj-alpha', bobDt.grant.personKey)?.status).toBe('active')

    // 2. In-flight run targeting Alice (memberId: null) MUST have been aborted with ZERO outbound send!
    expect(aliceAbortedInFlight).toBe(true)
    expect(inFlightResult.deliveryStatus).not.toBe('sent')
    expect(sentMessages.filter(m => m.chatId === 'cid_dm_alice')).toHaveLength(0)

    // 3. Subsequent trigger targeting Alice (memberId: null) MUST fail closed!
    holdAliceRun = false
    const afterRemovalAlice = await schedSvc.triggerProjectScheduleNow(
      schedForAlice.scheduleRuleId,
      'proj-alpha',
      '2026-12-20T16:10:00.000Z',
    )
    expect(afterRemovalAlice.deliveryStatus).toBe('suppressed')
    expect(sentMessages.filter(m => m.chatId === 'cid_dm_alice')).toHaveLength(0)

    // 4. Creator-independent project schedule created by Alice for Bob MUST remain active and deliver cleanly!
    expect(schedSvc.getSchedule(schedForBob.scheduleRuleId)?.schedule.state).toBe('active')
    const bobOcc = await schedSvc.triggerProjectScheduleNow(
      schedForBob.scheduleRuleId,
      'proj-alpha',
      '2026-12-20T16:15:00.000Z',
    )
    expect(bobOcc.executionStatus).toBe('completed')
    expect(bobOcc.deliveryStatus).toBe('sent')
    expect(sentMessages.filter(m => m.chatId === 'cid_dm_bob')).toHaveLength(1)

    // 5. Revoking Bob's sole enrolled device MUST also block Bob's null-memberId DingTalk schedule!
    await deployStore.revokeDeviceAsAdmin(adminActor, bob.deviceId, 'lost_laptop')
    const bobAfterDeviceRevoke = await schedSvc.triggerProjectScheduleNow(
      schedForBob.scheduleRuleId,
      'proj-alpha',
      '2026-12-20T16:20:00.000Z',
    )
    expect(bobAfterDeviceRevoke.deliveryStatus).toBe('suppressed')
    expect(sentMessages.filter(m => m.chatId === 'cid_dm_bob')).toHaveLength(1)

    // 6. Defense-in-depth: even if a DingTalk grant were still active, checkRecipientLiveAuthorization
    // checks dtGrant.memberId against active org members & devices (not just recipient.memberId).
    expect(checkRecipientLiveAuthorization(schedForBob).allowed).toBe(false)
    expect(personKey(ALICE_FEISHU)).toContain('ou_b4_alice')
  })
})
