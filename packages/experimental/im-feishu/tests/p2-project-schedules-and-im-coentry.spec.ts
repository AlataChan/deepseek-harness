/**
 * P2 Octopus Project Workspace backend verification suite covering:
 * 1. Host-admin provisioning, rotation, renewal, disablement, re-enablement, and revocation of
 *    dedicated least-privilege project agent execution identities + visible ACL/lifecycle exposure
 *    to authorized project members (and fail-closed denial for non-members/revoked devices/non-admins).
 * 2. Tenant-wide schedule ceilings, Linux project dispatcher toggle, emergency schedule disablement,
 *    and designated project manager CRUD via single-use Ed25519 `actionProof` (explicitly rejecting
 *    ordinary non-managers, undesignated host admins `HOST_ADMIN_NOT_MANAGER`, host-admin SSH bearer
 *    tokens on manager routes, tampered/replayed proofs, and ceiling violations).
 * 3. Tenant-unique `dispatchId` across projects, project-scoped occurrence deduplication, separate
 *    project delivery ingress (`im_ingress_project_scheduled_deliveries` + `dispatch_project_scheduled_delivery`),
 *    uncertain-send hold across restart without auto-replay, creator removal preserving project schedules
 *    while revoking removed creator's management & recipient rights, independent identity disablement/revocation
 *    blocking active/pending/restarted runs even while project & recipients remain authorized, delegation
 *    expiry surfacing `renewal_required`, recipient-drift rejection + explicit `reapprove_recipient_drift`,
 *    persisted retry & token circuit breakers across restart, and target withdrawal / permanent revocation.
 * 4. SQLite `im_cloud_schedules` v1 -> v2 in-place upgrade, fail-closed downgrade protection for v1
 *    readers, and operator-confirmed `recoverScheduleStoreForBinaryRollback` preserving safety locks.
 * 5. DingTalk private 1:1 DM challenge strictly required before group binding (failing closed before DM
 *    grant or after DM grant revocation), verified Feishu + DingTalk multi-project group co-entry updating
 *    the same transactional `CloudProjectWorkspaceService` Plan, Assets, and Activity views, and CLI P2
 *    role-restriction exit-3 guards.
 */

import { execFile as execFileCb } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import ScheduleService from '@deepseek-ai/dsh-schedule'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { SqliteStorageBackend } from '@deepseek-ai/dsh-storage-sqlite'
import {
  CLOUD_SCHEDULES_SCHEMA_VERSION,
  CloudDeploymentStore,
  CloudDingTalkStore,
  CloudProjectWorkspaceService,
  CloudScheduleError,
  CloudScheduleService,
  IngressDeploymentRouteStore,
  IngressProjectScheduledDeliveryStore,
  IngressRouteIpcClient,
  IngressRouteIpcServer,
  PRIVATE_PILOT_TOOLS,
  PROJECT_ASSET_PULL_TOOL,
  PROJECT_ASSET_PUSH_TOOL,
  PROJECT_KB_READ_TOOL,
  PROJECT_KB_RETRIEVE_TOOL,
  PROJECT_MATERIAL_TOOLS,
  PROJECT_PLAN_MUTATE_TOOL,
  PROJECT_PLAN_QUERY_TOOL,
  RemoteResidentAdminClient,
  ResidentAdminTlsServer,
  V6_CLOUD_RELEASE_MANIFEST_VERSIONS,
  cloudDeploymentDomainSpec,
  cloudDingTalkDomainSpec,
  cloudProjectWorkspaceDomainSpec,
  cloudSchedulesDomainSpec,
  createLinuxCapabilityInventory,
  deriveCloudReleaseFromLocalAuthoring,
  dingTalkPersonKey,
  executeImProjectCoentryCommand,
  extractDingTalkGroupChallengeCode,
  extractDingTalkParticipantChallengeCode,
  generateDeviceKeyPair,
  ingressDeploymentRouteDomainSpec,
  ingressProjectScheduledDeliveryDomainSpec,
  initAdminRegister,
  parseImProjectCoentryCommand,
  personKey,
  recoverScheduleStoreForBinaryRollback,
  signDeviceProof,
  type ProjectScheduleActionKind,
  type ProjectScheduleActionProof,
  type VerifiedPerson,
} from '../src/index.ts'
import { runCloudCliCommand } from '../src/cloud-cli-plugin.ts'

const execFile = promisify(execFileCb)
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.().catch(() => undefined)
  }
})

async function createSqliteStorage(dbPath: string, nameSuffix = randomUUID().slice(0, 8)): Promise<{
  ctx: Context
  domains: DomainFacility
  close: () => Promise<void>
}> {
  const ctx = new Context()
  new Storage(ctx)
  const backendName = `sqlite:p2-${nameSuffix}`
  const backend = new SqliteStorageBackend({ path: dbPath, journalMode: 'wal' })
  const unregisterBackend = ctx.storage.backend.register(backendName, backend)
  const domains = new DomainFacility(ctx, { backend: backendName, routes: {} })
  ctx.provide('storageDomain', domains)
  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    unregisterBackend()
    await backend.close()
    await ctx.fiber.dispose()
  }
  cleanups.push(close)
  return { ctx, domains, close }
}

async function generateSelfSignedCert(dir: string): Promise<{
  certPath: string
  keyPath: string
  certPem: string
  sha256: string
}> {
  const certPath = join(dir, 'server.crt')
  const keyPath = join(dir, 'server.key')
  await execFile('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2',
    '-subj', '/CN=127.0.0.1',
    '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost',
    '-keyout', keyPath, '-out', certPath,
  ])
  await chmod(keyPath, 0o600)
  const certPem = await readFile(certPath, 'utf8')
  const { stdout } = await execFile('openssl', ['x509', '-in', certPath, '-noout', '-fingerprint', '-sha256'])
  const sha256 = stdout.replace(/^.*=/, '').replaceAll(':', '').trim().toLowerCase()
  return { certPath, keyPath, certPem, sha256 }
}

const FEISHU_APP_ID = 'cli_p2_app'
const FEISHU_TENANT_ID = 'org_p2_feishu'
const DINGTALK_CLIENT_ID = 'ding_p2_client'
const DINGTALK_CORP_ID = 'corp_p2_dt'

const ALICE_FEISHU: VerifiedPerson = {
  provider: 'feishu',
  appId: FEISHU_APP_ID,
  tenantId: FEISHU_TENANT_ID,
  family: 'open_id',
  value: 'ou_alice_p2',
}
const BOB_FEISHU: VerifiedPerson = {
  provider: 'feishu',
  appId: FEISHU_APP_ID,
  tenantId: FEISHU_TENANT_ID,
  family: 'open_id',
  value: 'ou_bob_p2',
}
const CAROL_FEISHU: VerifiedPerson = {
  provider: 'feishu',
  appId: FEISHU_APP_ID,
  tenantId: FEISHU_TENANT_ID,
  family: 'open_id',
  value: 'ou_carol_p2',
}

async function buildSignedProof(
  client: RemoteResidentAdminClient,
  deviceToken: string,
  deviceId: string,
  privateKeyPem: string,
  projectCode: string,
  action: ProjectScheduleActionKind,
  payloadWithoutProof: Readonly<Record<string, unknown>>,
): Promise<ProjectScheduleActionProof> {
  const challenge = await client.requestProjectScheduleActionChallenge(deviceToken, {
    projectCode,
    action,
    payload: payloadWithoutProof,
  })
  return {
    challengeId: challenge.challengeId,
    deviceId,
    signatureBase64: signDeviceProof(privateKeyPem, challenge.payloadToSign),
  }
}

describe('P2 Octopus Project Workspace schedules, identities, separate delivery ingress, and IM co-entry', () => {
  it('enforces SSH host-admin identity lifecycle, tenant ceilings, designated-manager Ed25519 actionProof, undesignated host-admin rejection, and tenant-unique dispatchId', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-p2-authz-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const cert = await generateSelfSignedCert(root)
    const dbPath = join(root, 'tenant.sqlite')
    const registerPath = join(root, 'admin-register.json')
    const publishRoot = join(root, 'publish')
    await mkdir(publishRoot, { recursive: true, mode: 0o700 })

    const nowMs = Date.parse('2026-12-20T10:00:00.000Z')
    const nowFn = () => nowMs
    const nowDate = () => new Date(nowMs)

    await initAdminRegister({
      registerPath,
      tenantId: 'tenant-p2',
      organizationName: 'Octopus P2 Org',
      firstAdmin: {
        memberId: 'host-admin',
        displayName: 'Host Admin',
        sshPrincipal: 'host-admin@linux',
        authorizedProjects: ['proj-alpha', 'proj-beta'],
      },
      hostActor: 'it-root',
    })

    const { ctx, domains } = await createSqliteStorage(dbPath)
    const deployDomain = await domains.open(cloudDeploymentDomainSpec)
    const scheduleDomain = await domains.open(cloudSchedulesDomainSpec)
    const dshSchedule = new ScheduleService(ctx, {})

    const inventory = createLinuxCapabilityInventory({
      tenantId: 'tenant-p2',
      authorizedProjects: ['proj-alpha', 'proj-beta'],
      availableModelRoutes: [{ provider: 'deepseek-official', model: 'deepseek-v4-flash' }],
      provisionedModelCredentialRefs: ['deepseek-official:default'],
    })

    const store = await CloudDeploymentStore.open({
      domain: deployDomain,
      stateDirectory: root,
      publishRoot,
      adminRegisterPath: registerPath,
      getInventory: () => inventory,
      initialSeed: { projectCode: 'proj-alpha' },
      now: nowFn,
    })

    // Enroll host-admin (NOT designated manager), mgr-alice (designated manager), bob (member), carol (outsider).
    const adminKeys = generateDeviceKeyPair()
    const firstInit = await store.beginFirstAdminEnrollment({
      memberId: 'host-admin',
      deviceLabel: 'Host Admin Mac',
      publicKeyPem: adminKeys.publicKeyPem,
    })
    await store.verifySshChallenge({
      challengeId: firstInit.challengeId,
      tenantId: 'tenant-p2',
      memberId: 'host-admin',
      deviceId: firstInit.deviceId,
      publicKeyFingerprint: firstInit.publicKeyFingerprint,
      nonce: firstInit.nonce,
      verifiedSshPrincipal: 'host-admin@linux',
      sshKeyKind: 'admin_personal',
    })
    const adminDone = await store.completeFirstAdminEnrollment({
      enrollmentId: firstInit.enrollmentId,
      challengeId: firstInit.challengeId,
      signatureBase64: signDeviceProof(adminKeys.privateKeyPem, firstInit.proofChallenge),
    })
    const adminSessionToken = adminDone.adminSession.sessionToken
    const adminDeviceToken = adminDone.deviceToken
    const adminActor = store.authenticateAdminSessionToken(adminSessionToken)

    async function enrollMember(
      memberId: string,
      displayName: string,
      projects: readonly string[],
      feishuPerson: VerifiedPerson,
    ) {
      const keys = generateDeviceKeyPair()
      const inv = await store.createInvitation(adminActor, {
        intendedMemberId: memberId,
        intendedDisplayName: displayName,
        authorizedProjects: [...projects],
        intendedFeishuPerson: feishuPerson,
      })
      const claimed = await store.claimInvitation({
        inviteCode: inv.inviteCode,
        deviceLabel: `${displayName} Mac`,
        publicKeyPem: keys.publicKeyPem,
      })
      await store.confirmMemberEnrollment(adminActor, {
        enrollmentId: claimed.enrollmentId,
        verificationCode: claimed.verificationCode,
      })
      const done = await store.completeMemberEnrollment({
        enrollmentId: claimed.enrollmentId,
        signatureBase64: signDeviceProof(keys.privateKeyPem, claimed.proofChallenge),
      })
      return {
        memberId,
        deviceId: done.device.deviceId,
        deviceToken: done.deviceToken,
        privateKeyPem: keys.privateKeyPem,
      }
    }

    const alice = await enrollMember('mgr-alice', 'Alice Manager', ['proj-alpha', 'proj-beta'], ALICE_FEISHU)
    const bob = await enrollMember('member-bob', 'Bob Member', ['proj-alpha'], BOB_FEISHU)
    const carol = await enrollMember('member-carol', 'Carol Outsider', ['proj-beta'], CAROL_FEISHU)

    const isDesignatedManager = (memberId: string): boolean => memberId === 'mgr-alice'
    const activeMembers = new Map<string, { memberId: string; person: VerifiedPerson; projects: Set<string> }>([
      ['mgr-alice', { memberId: 'mgr-alice', person: ALICE_FEISHU, projects: new Set(['proj-alpha', 'proj-beta']) }],
      ['member-bob', { memberId: 'member-bob', person: BOB_FEISHU, projects: new Set(['proj-alpha']) }],
      ['member-carol', { memberId: 'member-carol', person: CAROL_FEISHU, projects: new Set(['proj-beta']) }],
    ])

    const executedCalls: Array<{ scheduleRuleId: string; identityId?: string | undefined; prompt: string }> = []
    const projectDispatches: Array<{ projectCode: string; dispatchId: string; identityId: string; recipient: string; text: string }> = []

    const schedSvc = new CloudScheduleService(
      scheduleDomain,
      dshSchedule,
      {
        tenantId: 'tenant-p2',
        isProjectAuthorized: projectCode => projectCode === 'proj-alpha' || projectCode === 'proj-beta',
        activeEmployeeId: () => 'proj-alpha-employee',
        resolveProjectTargetId: projectCode => `${projectCode}-employee`,
        getAuthorizationSeqs: () => ({ authorizationSeq: 1, membershipAuthSeq: 1 }),
        checkRecipientLiveAuthorization: (schedule, opts) => {
          const recipient = opts?.recipientOverride ?? schedule.recipient
          for (const m of activeMembers.values()) {
            if (personKey(m.person) === recipient.personKey && m.projects.has(schedule.projectCode)) {
              return { allowed: true, revisionId: `rev-${schedule.projectCode}-1`, generation: 1 }
            }
          }
          return { allowed: false, reason: `Recipient '${recipient.personKey}' is not authorized for project '${schedule.projectCode}'` }
        },
        executeScheduledRun: async (input) => {
          executedCalls.push({
            scheduleRuleId: input.schedule.scheduleRuleId,
            identityId: input.executionIdentity?.identityId,
            prompt: input.schedule.prompt,
          })
          return {
            taskId: `task-${input.occurrenceKey}`,
            sessionId: `sess-${randomUUID().slice(0, 8)}`,
            replyText: `Summary for ${input.schedule.projectCode}:${input.schedule.dispatchId ?? 'legacy'}`,
            stepsUsed: 2,
            tokensUsed: 150,
          }
        },
        sendOutboundMessage: async ({ schedule, occurrence, text }) => {
          projectDispatches.push({
            projectCode: schedule.projectCode,
            dispatchId: schedule.dispatchId ?? 'legacy',
            identityId: occurrence.executionIdentityId ?? 'none',
            recipient: schedule.recipient.personKey,
            text,
          })
          return { kind: 'sent', messageId: `om_p2_${projectDispatches.length}` }
        },
      },
      { now: nowDate, sqlitePath: dbPath, projectDispatcherEnabled: true },
    )
    await schedSvc.reconcileStartup()
    cleanups.push(() => schedSvc.close())

    const tlsServer = new ResidentAdminTlsServer(
      {
        host: '127.0.0.1',
        port: 0,
        certPath: cert.certPath,
        keyPath: cert.keyPath,
      },
      store,
      nowFn,
      undefined,
      undefined,
      {
        getTenantScheduleCeilings: () => schedSvc.getTenantCeilings(),
        setTenantScheduleCeilings: (actor, input) => schedSvc.setTenantCeilings(input, actor.memberId ?? actor.tokenId),
        listProjectIdentities: () => schedSvc.listProjectIdentities(),
        provisionProjectIdentity: (actor, input) => schedSvc.provisionProjectIdentity(input, actor.memberId ?? actor.tokenId),
        rotateProjectIdentity: (actor, input) => schedSvc.rotateProjectIdentity(input, actor.memberId ?? actor.tokenId),
        renewProjectIdentity: (actor, input) => schedSvc.renewProjectIdentity(input, actor.memberId ?? actor.tokenId),
        disableProjectIdentity: (actor, input) => schedSvc.disableProjectIdentity(input, actor.memberId ?? actor.tokenId),
        enableProjectIdentity: (actor, input) => schedSvc.enableProjectIdentity(input, actor.memberId ?? actor.tokenId),
        revokeProjectIdentity: (actor, input) => schedSvc.revokeProjectIdentity(input, actor.memberId ?? actor.tokenId),
        emergencyDisableSchedule: (actor, input) => schedSvc.emergencyDisableSchedule(
          input.scheduleRuleId,
          actor.memberId ?? actor.tokenId,
          input.reason,
        ),
        listProjectSchedules: (device, input) => {
          if (!device.authorizedProjects.includes(input.projectCode)) {
            throw new CloudScheduleError('PROJECT_NOT_AUTHORIZED', 403, `Not authorized for '${input.projectCode}'`)
          }
          const ceilings = schedSvc.getTenantCeilings()
          return {
            schedules: schedSvc.listSchedules({ projectCode: input.projectCode, ownershipKind: 'project_owned', state: input.state }),
            identity: schedSvc.getProjectIdentity(input.projectCode),
            ceilings,
            dispatcherEnabled: ceilings.projectSchedulingEnabled,
          }
        },
        getProjectSchedule: (device, input) => {
          if (!device.authorizedProjects.includes(input.projectCode)) {
            throw new CloudScheduleError('PROJECT_NOT_AUTHORIZED', 403, `Not authorized for '${input.projectCode}'`)
          }
          const detail = schedSvc.getSchedule(input.scheduleRuleId)
          if (!detail || detail.schedule.projectCode !== input.projectCode || detail.schedule.ownershipKind !== 'project_owned') {
            throw new CloudScheduleError('SCHEDULE_NOT_FOUND', 404, 'Project schedule not found')
          }
          return {
            schedule: detail.schedule,
            occurrences: detail.occurrences,
            identity: schedSvc.getProjectIdentity(input.projectCode),
          }
        },
        listProjectScheduleOccurrences: (device, input) => {
          if (!device.authorizedProjects.includes(input.projectCode)) {
            throw new CloudScheduleError('PROJECT_NOT_AUTHORIZED', 403, `Not authorized for '${input.projectCode}'`)
          }
          return schedSvc.listOccurrences({
            projectCode: input.projectCode,
            scheduleRuleId: input.scheduleRuleId,
            deliveryStatus: input.deliveryStatus,
          })
        },
        getProjectScheduleIdentity: (device, projectCode) => {
          if (!device.authorizedProjects.includes(projectCode)) {
            throw new CloudScheduleError('PROJECT_NOT_AUTHORIZED', 403, `Not authorized for '${projectCode}'`)
          }
          const ceilings = schedSvc.getTenantCeilings()
          return {
            identity: schedSvc.getProjectIdentity(projectCode),
            ceilings,
            dispatcherEnabled: ceilings.projectSchedulingEnabled,
          }
        },
        issueProjectScheduleActionChallenge: (device, input) => {
          if (!isDesignatedManager(device.memberId)) {
            if (device.role === 'admin') {
              throw new CloudScheduleError('HOST_ADMIN_NOT_MANAGER', 403, 'Host admin cannot manage project schedules without manager role')
            }
            throw new CloudScheduleError('NOT_DESIGNATED_MANAGER', 403, 'Only designated project managers can modify project schedules')
          }
          return schedSvc.issueProjectScheduleActionChallenge({
            projectCode: input.projectCode,
            memberId: device.memberId,
            deviceId: device.deviceId,
            action: input.action,
            payload: input.payload,
          })
        },
        createProjectSchedule: async (device, publicKeyPem, input, rawBody) => {
          if (!isDesignatedManager(device.memberId)) {
            throw new CloudScheduleError(device.role === 'admin' ? 'HOST_ADMIN_NOT_MANAGER' : 'NOT_DESIGNATED_MANAGER', 403, 'Not manager')
          }
          await schedSvc.verifyAndConsumeProjectScheduleActionProof({
            projectCode: input.projectCode,
            memberId: device.memberId,
            deviceId: device.deviceId,
            devicePublicKeyPem: publicKeyPem,
            action: 'create_project_schedule',
            payload: rawBody,
            actionProof: input.actionProof,
          })
          return schedSvc.createProjectSchedule(input, device.memberId)
        },
        updateProjectSchedule: async (device, publicKeyPem, input, rawBody) => {
          if (!isDesignatedManager(device.memberId)) {
            throw new CloudScheduleError(device.role === 'admin' ? 'HOST_ADMIN_NOT_MANAGER' : 'NOT_DESIGNATED_MANAGER', 403, 'Not manager')
          }
          await schedSvc.verifyAndConsumeProjectScheduleActionProof({
            projectCode: input.projectCode,
            memberId: device.memberId,
            deviceId: device.deviceId,
            devicePublicKeyPem: publicKeyPem,
            action: 'update_project_schedule',
            payload: rawBody,
            actionProof: input.actionProof,
          })
          return schedSvc.updateProjectSchedule(input, device.memberId)
        },
        stopProjectSchedule: async (device, publicKeyPem, input, rawBody) => {
          if (!isDesignatedManager(device.memberId)) {
            throw new CloudScheduleError(device.role === 'admin' ? 'HOST_ADMIN_NOT_MANAGER' : 'NOT_DESIGNATED_MANAGER', 403, 'Not manager')
          }
          await schedSvc.verifyAndConsumeProjectScheduleActionProof({
            projectCode: input.projectCode,
            memberId: device.memberId,
            deviceId: device.deviceId,
            devicePublicKeyPem: publicKeyPem,
            action: 'stop_project_schedule',
            payload: rawBody,
            actionProof: input.actionProof,
          })
          return schedSvc.stopProjectSchedule(input.scheduleRuleId, input.projectCode, device.memberId, input.reason)
        },
        triggerProjectSchedule: async (device, publicKeyPem, input, rawBody) => {
          if (!isDesignatedManager(device.memberId)) {
            throw new CloudScheduleError(device.role === 'admin' ? 'HOST_ADMIN_NOT_MANAGER' : 'NOT_DESIGNATED_MANAGER', 403, 'Not manager')
          }
          await schedSvc.verifyAndConsumeProjectScheduleActionProof({
            projectCode: input.projectCode,
            memberId: device.memberId,
            deviceId: device.deviceId,
            devicePublicKeyPem: publicKeyPem,
            action: 'trigger_project_schedule',
            payload: rawBody,
            actionProof: input.actionProof,
          })
          return schedSvc.triggerProjectScheduleNow(input.scheduleRuleId, input.projectCode, input.occurrenceAtOverride)
        },
        reconcileProjectScheduleOccurrence: async (device, publicKeyPem, input, rawBody) => {
          if (!isDesignatedManager(device.memberId)) {
            throw new CloudScheduleError(device.role === 'admin' ? 'HOST_ADMIN_NOT_MANAGER' : 'NOT_DESIGNATED_MANAGER', 403, 'Not manager')
          }
          await schedSvc.verifyAndConsumeProjectScheduleActionProof({
            projectCode: input.projectCode,
            memberId: device.memberId,
            deviceId: device.deviceId,
            devicePublicKeyPem: publicKeyPem,
            action: 'reconcile_project_schedule',
            payload: rawBody,
            actionProof: input.actionProof,
          })
          return schedSvc.reconcileProjectOccurrence(input, input.projectCode, device.memberId)
        },
      },
    )
    const addr = await tlsServer.listen()
    cleanups.push(() => tlsServer.close())

    const client = new RemoteResidentAdminClient({
      endpointUrl: `https://${addr.host}:${addr.port}`,
      caCertPem: cert.certPem,
      serverCertSha256: cert.sha256,
    })

    // 1. Non-admin (designated manager Alice and ordinary Bob) CANNOT configure ceilings or provision identities.
    await expect(client.setTenantScheduleCeilings(alice.deviceToken, {
      projectSchedulingEnabled: true,
    })).rejects.toMatchObject({ statusCode: 403 })
    await expect(client.provisionProjectIdentity(bob.deviceToken, {
      projectCode: 'proj-alpha',
      displayName: 'Unauthorized Attempt',
      allowedTools: [PROJECT_PLAN_QUERY_TOOL],
      allowedChannels: ['feishu'],
      allowedTargetIds: ['proj-alpha-employee'],
      delegationTtlMs: 3600_000,
    })).rejects.toMatchObject({ statusCode: 403 })

    // 2. SSH-verified host admin sets tenant ceilings & enables Linux project scheduler, and provisions identities.
    const ceilResp = await client.setTenantScheduleCeilings(adminSessionToken, {
      projectSchedulingEnabled: true,
      maxActiveSchedulesPerProject: 2,
      minIntervalSeconds: 300,
      maxStepsPerRun: 6,
      maxRetriesPerOccurrence: 2,
      maxConsecutiveFailures: 2,
      maxTokensPerRun: 2000,
      maxTokensPerScheduleTotal: 4000,
      maxTokensPerProjectDaily: 8000,
      allowedChannels: ['feishu', 'dingtalk'],
    })
    expect(ceilResp.ceilings.projectSchedulingEnabled).toBe(true)
    expect(ceilResp.ceilings.minIntervalSeconds).toBe(300)

    const provAlpha = await client.provisionProjectIdentity(adminSessionToken, {
      projectCode: 'proj-alpha',
      displayName: 'Alpha Project Agent',
      allowedTools: [PROJECT_PLAN_QUERY_TOOL, PROJECT_PLAN_MUTATE_TOOL, PROJECT_KB_RETRIEVE_TOOL],
      allowedChannels: ['feishu', 'dingtalk'],
      allowedTargetIds: ['proj-alpha-employee'],
      delegationTtlMs: 7_200_000,
    })
    expect(provAlpha.identity.acl.hostAdmin).toBe(false)
    expect(provAlpha.identity.status).toBe('active')
    expect(provAlpha.identity.effectiveStatus).toBe('active')
    expect(provAlpha.identity.projectCode).toBe('proj-alpha')
    expect(provAlpha.identity.rotationGeneration).toBe(1)

    const provBeta = await client.provisionProjectIdentity(adminSessionToken, {
      projectCode: 'proj-beta',
      displayName: 'Beta Project Agent',
      allowedTools: [PROJECT_PLAN_QUERY_TOOL],
      allowedChannels: ['feishu'],
      allowedTargetIds: ['proj-beta-employee'],
      delegationTtlMs: 7_200_000,
    })
    expect(provBeta.identity.projectCode).toBe('proj-beta')

    // Rotate identity as host admin; verify rotationGeneration increments.
    const rotated = await client.rotateProjectIdentity(adminSessionToken, {
      identityId: provAlpha.identity.identityId,
      reason: 'Scheduled key hygiene rotation',
    })
    expect(rotated.identity.rotationGeneration).toBe(2)

    // 3. Enrolled project member Bob CAN inspect visible ACL & lifecycle status; outsider Carol is DENIED.
    const bobIdView = await client.getProjectScheduleIdentity(bob.deviceToken, 'proj-alpha')
    expect(bobIdView.identity?.identityId).toBe(provAlpha.identity.identityId)
    expect(bobIdView.identity?.acl.hostAdmin).toBe(false)
    expect(bobIdView.identity?.acl.allowedTools).toEqual([
      PROJECT_PLAN_QUERY_TOOL,
      PROJECT_PLAN_MUTATE_TOOL,
      PROJECT_KB_RETRIEVE_TOOL,
    ])
    expect(bobIdView.dispatcherEnabled).toBe(true)

    await expect(client.getProjectScheduleIdentity(carol.deviceToken, 'proj-alpha')).rejects.toMatchObject({
      statusCode: 403,
      code: 'PROJECT_NOT_AUTHORIZED',
    })

    // 4. Ordinary member Bob AND undesignated host admin CANNOT create/modify project schedules!
    await expect(client.requestProjectScheduleActionChallenge(bob.deviceToken, {
      projectCode: 'proj-alpha',
      action: 'create_project_schedule',
      payload: { projectCode: 'proj-alpha' },
    })).rejects.toMatchObject({ statusCode: 403, code: 'NOT_DESIGNATED_MANAGER' })

    await expect(client.requestProjectScheduleActionChallenge(adminDeviceToken, {
      projectCode: 'proj-alpha',
      action: 'create_project_schedule',
      payload: { projectCode: 'proj-alpha' },
    })).rejects.toMatchObject({ statusCode: 403, code: 'HOST_ADMIN_NOT_MANAGER' })

    // 5. Designated manager Alice creates a project schedule using Ed25519 actionProof; host-admin SSH bearer rejected!
    const createPayload = {
      projectCode: 'proj-alpha',
      dispatchId: 'alpha-daily-digest',
      title: 'Alpha Daily Digest',
      prompt: 'Summarize active plan items for proj-alpha.',
      timing: { kind: 'every' as const, every_seconds: 600 },
      clientTimeZone: 'UTC',
      recipient: {
        channel: 'feishu' as const,
        appId: FEISHU_APP_ID,
        enterpriseId: FEISHU_TENANT_ID,
        personKey: personKey(BOB_FEISHU),
        memberId: 'member-bob',
        destinationChatId: 'oc_alpha_dm',
        destinationType: 'p2p' as const,
      },
      budget: {
        maxStepsPerRun: 4,
        maxRetriesPerOccurrence: 2,
        maxConsecutiveFailures: 2,
        maxTokensPerRun: 1500,
        maxTokensPerScheduleTotal: 3000,
      },
    }
    const createProof = await buildSignedProof(
      client,
      alice.deviceToken,
      alice.deviceId,
      alice.privateKeyPem,
      'proj-alpha',
      'create_project_schedule',
      createPayload,
    )

    // Host-admin SSH bearer token MUST be rejected on manager mutation endpoint!
    await expect(client.createProjectSchedule(adminSessionToken, {
      ...createPayload,
      actionProof: createProof,
    })).rejects.toMatchObject({ statusCode: 403, code: 'NON_DEVICE_TOKEN_REJECTED' })

    // Tampered payload with original proof MUST be rejected!
    await expect(client.createProjectSchedule(undefined, {
      ...createPayload,
      title: 'TAMPERED TITLE',
      actionProof: createProof,
    })).rejects.toMatchObject({ statusCode: 403, code: 'PROOF_INVALID' })

    // Valid proof succeeds cleanly without bearer token (matching native broker dispatch).
    const created = await client.createProjectSchedule(undefined, {
      ...createPayload,
      actionProof: createProof,
    })
    expect(created.schedule.ownershipKind).toBe('project_owned')
    expect(created.schedule.dispatchId).toBe('alpha-daily-digest')
    expect(created.schedule.executionIdentityId).toBe(provAlpha.identity.identityId)
    expect(created.schedule.state).toBe('active')

    // Replaying the same single-use proof MUST be rejected!
    await expect(client.createProjectSchedule(undefined, {
      ...createPayload,
      actionProof: createProof,
    })).rejects.toMatchObject({ statusCode: 409, code: 'PROOF_REPLAYED' })

    // 6. Ceiling violation (`every_seconds < minIntervalSeconds`) MUST be rejected!
    const fastPayload = {
      ...createPayload,
      dispatchId: 'alpha-too-fast',
      timing: { kind: 'every' as const, every_seconds: 60 },
    }
    const fastProof = await buildSignedProof(
      client,
      alice.deviceToken,
      alice.deviceId,
      alice.privateKeyPem,
      'proj-alpha',
      'create_project_schedule',
      fastPayload,
    )
    await expect(client.createProjectSchedule(undefined, {
      ...fastPayload,
      actionProof: fastProof,
    })).rejects.toMatchObject({ statusCode: 403, code: 'CEILING_EXCEEDED' })

    // 7. Tenant-unique `dispatchId` MUST reject collision in a DIFFERENT project (`proj-beta`)!
    const dupBetaPayload = {
      ...createPayload,
      projectCode: 'proj-beta',
      dispatchId: 'alpha-daily-digest',
      recipient: {
        ...createPayload.recipient,
        personKey: personKey(CAROL_FEISHU),
        memberId: 'member-carol',
      },
    }
    const dupBetaProof = await buildSignedProof(
      client,
      alice.deviceToken,
      alice.deviceId,
      alice.privateKeyPem,
      'proj-beta',
      'create_project_schedule',
      dupBetaPayload,
    )
    await expect(client.createProjectSchedule(undefined, {
      ...dupBetaPayload,
      actionProof: dupBetaProof,
    })).rejects.toMatchObject({ statusCode: 409, code: 'DISPATCH_ID_CONFLICT' })

    // 8. Trigger occurrence via signed proof -> runs under dedicated project agent identity!
    const triggerPayload = {
      projectCode: 'proj-alpha',
      scheduleRuleId: created.schedule.scheduleRuleId,
      occurrenceAtOverride: '2026-12-20T10:10:00.000Z',
    }
    const trigProof = await buildSignedProof(
      client,
      alice.deviceToken,
      alice.deviceId,
      alice.privateKeyPem,
      'proj-alpha',
      'trigger_project_schedule',
      triggerPayload,
    )
    const triggered = await client.triggerProjectSchedule(undefined, {
      ...triggerPayload,
      actionProof: trigProof,
    })
    expect(triggered.occurrence.executionStatus).toBe('completed')
    expect(triggered.occurrence.deliveryStatus).toBe('sent')
    expect(triggered.occurrence.executionIdentityId).toBe(provAlpha.identity.identityId)
    expect(triggered.occurrence.dispatchId).toBe('alpha-daily-digest')
    expect(triggered.occurrence.stepsUsed).toBe(2)
    expect(triggered.occurrence.tokensUsed).toBe(150)
    expect(projectDispatches).toHaveLength(1)
    expect(projectDispatches[0]?.identityId).toBe(provAlpha.identity.identityId)

    // Deduplication: triggering the exact same occurrenceAtOverride returns the settled occurrence without re-running!
    const trigProof2 = await buildSignedProof(
      client,
      alice.deviceToken,
      alice.deviceId,
      alice.privateKeyPem,
      'proj-alpha',
      'trigger_project_schedule',
      triggerPayload,
    )
    const triggeredAgain = await client.triggerProjectSchedule(undefined, {
      ...triggerPayload,
      actionProof: trigProof2,
    })
    expect(triggeredAgain.occurrence.occurrenceKey).toBe(triggered.occurrence.occurrenceKey)
    expect(executedCalls).toHaveLength(1)
    expect(projectDispatches).toHaveLength(1)

    // 9. Host admin emergency-disables the project schedule cleanly.
    const emerg = await client.emergencyDisableSchedule(adminSessionToken, {
      scheduleRuleId: created.schedule.scheduleRuleId,
      reason: 'Emergency compliance hold',
    })
    expect(emerg.schedule.state).toBe('suspended')
    expect(emerg.schedule.stopReason).toContain('Emergency compliance hold')
  })

  it('enforces separate project delivery ingress, creator removal, independent identity disablement, delegation expiry, recipient drift, retry/token circuit breakers, and uncertain-send hold across restart', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-p2-lifecycle-')))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const tenantDbPath = join(root, 'tenant.sqlite')
    const ingressDbPath = join(root, 'ingress.sqlite')
    const ipcDir = await realpath(await mkdtemp('/tmp/dshp2r-'))
    await chmod(ipcDir, 0o700)
    cleanups.push(() => rm(ipcDir, { recursive: true, force: true }))
    const routeSock = join(ipcDir, 'route.sock')

    let nowMs = Date.parse('2026-12-20T12:00:00.000Z')
    const nowFn = () => nowMs
    const nowDate = () => new Date(nowMs)

    // Mount separate ingress route store & separate P2 project scheduled delivery store!
    const ingressStorage = await createSqliteStorage(ingressDbPath, 'ing1')
    const routeDomain = await ingressStorage.domains.open(ingressDeploymentRouteDomainSpec)
    const projDelivDomain = await ingressStorage.domains.open(ingressProjectScheduledDeliveryDomainSpec)
    const ingressRouteStore = new IngressDeploymentRouteStore(routeDomain, nowFn)
    const projDeliveryStore = new IngressProjectScheduledDeliveryStore(projDelivDomain, nowDate)

    // Register bound Feishu group for proj-alpha ONLY.
    await ingressRouteStore.syncFeishuGroupRoute({
      tenantId: 'tenant-p2',
      action: 'activate',
      route: {
        routeId: `${FEISHU_APP_ID}:oc_group_alpha`,
        tenantId: 'tenant-p2',
        feishuTenantId: FEISHU_TENANT_ID,
        appId: FEISHU_APP_ID,
        projectCode: 'proj-alpha',
        revisionId: 'rev-alpha-1',
        generation: 1,
        chatId: 'oc_group_alpha',
        botOpenId: 'ou_bot_p2',
        recipientPolicy: 'group_reply',
        groupReadable: true,
        approvers: [],
        enabled: true,
        confirmedByTokenId: 'tok-admin',
        confirmedAt: new Date(nowMs).toISOString(),
        disabledAt: null,
      },
    })

    let outboundMode: 'sent' | 'uncertain' = 'sent'
    let rawSendCalls = 0
    ingressRouteStore.setProjectScheduledDeliveryHooks({
      dispatchProjectScheduledDelivery: async (cmd) => {
        // Cross-project misdelivery fail-closed check on separate project delivery ingress!
        if (cmd.destinationType === 'group') {
          const bound = ingressRouteStore.findActiveGroupRouteForProject(cmd.appId, cmd.destinationChatId, cmd.projectCode)
          if (!bound) {
            return { kind: 'definite_failure', error: `Group '${cmd.destinationChatId}' is not bound to project '${cmd.projectCode}'` }
          }
        }
        return projDeliveryStore.runGuardedSend(
          {
            tenantId: cmd.tenantId,
            projectCode: cmd.projectCode,
            dispatchId: cmd.dispatchId,
            occurrenceKey: cmd.occurrenceKey,
            executionIdentityId: cmd.executionIdentityId,
            channel: cmd.channel,
            idempotencyKey: cmd.idempotencyKey,
            destinationChatId: cmd.destinationChatId,
            destinationType: cmd.destinationType,
          },
          async () => {
            rawSendCalls += 1
            if (outboundMode === 'uncertain') {
              return { kind: 'uncertain', error: 'Socket timeout after HTTP write' }
            }
            return { kind: 'sent', messageId: `om_proj_deliv_${rawSendCalls}` }
          },
        )
      },
    })

    const routeServer = new IngressRouteIpcServer(routeSock, 'tenant-p2', ingressRouteStore)
    await routeServer.listen()
    cleanups.push(() => routeServer.close())
    const routeClient = new IngressRouteIpcClient(routeSock, 'tenant-p2')

    // Verify separate ingress rejects cross-project group misdelivery directly!
    const misdelivery = await routeClient.dispatchProjectScheduledDelivery({
      tenantId: 'tenant-p2',
      projectCode: 'proj-beta',
      dispatchId: 'beta-wrong-group',
      occurrenceKey: 'occ-wrong-group',
      executionIdentityId: randomUUID(),
      channel: 'feishu',
      appId: FEISHU_APP_ID,
      enterpriseId: FEISHU_TENANT_ID,
      destinationChatId: 'oc_group_alpha',
      destinationType: 'group',
      recipientPersonKey: personKey(CAROL_FEISHU),
      idempotencyKey: 'idem-wrong-group',
      text: 'Must fail closed',
    })
    expect(misdelivery.kind).toBe('definite_failure')
    expect(rawSendCalls).toBe(0)

    // Boot tenant CloudScheduleService backed by SQLite.
    const removedMembers = new Set<string>()
    const authSeq = 1
    let membershipAuthSeq = 1
    let runBehavior: 'ok' | 'fail' | 'heavy_tokens' = 'ok'
    let runCount = 0

    const openScheduleService = async (tag: string, onExecuteHook?: () => Promise<void> | void) => {
      const st = await createSqliteStorage(tenantDbPath, tag)
      const domain = await st.domains.open(cloudSchedulesDomainSpec)
      const scheduler = new ScheduleService(st.ctx, {})
      const svc = new CloudScheduleService(
        domain,
        scheduler,
        {
          tenantId: 'tenant-p2',
          isProjectAuthorized: projectCode => projectCode === 'proj-alpha',
          activeEmployeeId: () => 'proj-alpha-emp',
          resolveProjectTargetId: p => `${p}-emp`,
          getAuthorizationSeqs: () => ({ authorizationSeq: authSeq, membershipAuthSeq }),
          checkRecipientLiveAuthorization: (schedule, opts) => {
            const recipient = opts?.recipientOverride ?? schedule.recipient
            if (recipient.personKey === personKey(ALICE_FEISHU) && removedMembers.has('mgr-alice')) {
              return { allowed: false, reason: 'Creator Alice was removed from the organization' }
            }
            if (recipient.personKey === personKey(BOB_FEISHU) && removedMembers.has('member-bob')) {
              return { allowed: false, reason: 'Recipient Bob was removed' }
            }
            return { allowed: true, revisionId: 'rev-alpha-1', generation: 1 }
          },
          executeScheduledRun: async (input) => {
            runCount += 1
            await onExecuteHook?.()
            if (runBehavior === 'fail') {
              throw new Error('Simulated transient provider failure')
            }
            return {
              taskId: `t-${runCount}`,
              sessionId: `s-${runCount}`,
              replyText: `Run ${runCount} under ${input.executionIdentity?.identityId ?? 'none'}`,
              stepsUsed: 1,
              tokensUsed: runBehavior === 'heavy_tokens' ? 900 : 100,
            }
          },
          sendOutboundMessage: ({ schedule, occurrence, text }) => routeClient.dispatchProjectScheduledDelivery({
            tenantId: 'tenant-p2',
            projectCode: schedule.projectCode,
            dispatchId: schedule.dispatchId ?? schedule.scheduleRuleId,
            occurrenceKey: occurrence.occurrenceKey,
            executionIdentityId: occurrence.executionIdentityId ?? schedule.executionIdentityId ?? randomUUID(),
            channel: schedule.recipient.channel,
            appId: schedule.recipient.appId,
            enterpriseId: schedule.recipient.enterpriseId,
            destinationChatId: schedule.recipient.destinationChatId,
            destinationType: schedule.recipient.destinationType,
            recipientPersonKey: schedule.recipient.personKey,
            idempotencyKey: occurrence.deliveryKey,
            text,
          }),
        },
        { now: nowDate, sqlitePath: tenantDbPath, projectDispatcherEnabled: true },
      )
      await svc.reconcileStartup()
      cleanups.push(() => svc.close())
      return { st, svc }
    }

    const boot1 = await openScheduleService('boot1')
    await boot1.svc.setTenantCeilings({
      projectSchedulingEnabled: true,
      maxActiveSchedulesPerProject: 5,
      minIntervalSeconds: 60,
      maxStepsPerRun: 5,
      maxRetriesPerOccurrence: 1,
      maxConsecutiveFailures: 2,
      maxTokensPerRun: 1500,
      maxTokensPerScheduleTotal: 1500,
      maxTokensPerProjectDaily: 5000,
      allowedChannels: ['feishu', 'dingtalk'],
    }, 'host-admin')
    const identity = await boot1.svc.provisionProjectIdentity({
      projectCode: 'proj-alpha',
      displayName: 'Alpha Bot',
      allowedTools: [PROJECT_PLAN_QUERY_TOOL],
      allowedChannels: ['feishu'],
      allowedTargetIds: ['proj-alpha-emp'],
      delegationTtlMs: 3_600_000, // expires at 13:00Z
    }, 'host-admin')

    // Create two project-owned schedules by creator Alice:
    // (A) delivers to authorized group/Bob; (B) delivers directly to creator Alice.
    const schedForBob = await boot1.svc.createProjectSchedule({
      projectCode: 'proj-alpha',
      dispatchId: 'alpha-bob-digest',
      title: 'Alpha Group Digest',
      prompt: 'Report status',
      timing: { kind: 'every', every_seconds: 120 },
      clientTimeZone: 'UTC',
      recipient: {
        channel: 'feishu',
        appId: FEISHU_APP_ID,
        enterpriseId: FEISHU_TENANT_ID,
        personKey: personKey(BOB_FEISHU),
        memberId: 'member-bob',
        destinationChatId: 'oc_group_alpha',
        destinationType: 'group',
      },
      budget: {
        maxStepsPerRun: 4,
        maxRetriesPerOccurrence: 1,
        maxConsecutiveFailures: 2,
        maxTokensPerRun: 1500,
        maxTokensPerScheduleTotal: 1500,
      },
    }, 'mgr-alice')
    const schedForAlice = await boot1.svc.createProjectSchedule({
      projectCode: 'proj-alpha',
      dispatchId: 'alpha-alice-dm',
      title: 'Alpha Creator DM',
      prompt: 'Creator personal report',
      timing: { kind: 'every', every_seconds: 120 },
      clientTimeZone: 'UTC',
      recipient: {
        channel: 'feishu',
        appId: FEISHU_APP_ID,
        enterpriseId: FEISHU_TENANT_ID,
        personKey: personKey(ALICE_FEISHU),
        memberId: 'mgr-alice',
        destinationChatId: 'oc_alice_dm',
        destinationType: 'p2p',
      },
      budget: {
        maxStepsPerRun: 4,
        maxRetriesPerOccurrence: 1,
        maxConsecutiveFailures: 2,
        maxTokensPerRun: 1500,
        maxTokensPerScheduleTotal: 1500,
      },
    }, 'mgr-alice')

    // 1. Creator removal: remove Alice -> project-owned schedule STILL runs for Bob under dedicated project identity,
    // while Alice's recipient delivery is IMMEDIATELY suppressed!
    removedMembers.add('mgr-alice')
    membershipAuthSeq += 1
    await boot1.svc.handleLiveRevocation({ kind: 'member_removed', memberId: 'mgr-alice' })

    const bobOcc = await boot1.svc.triggerProjectScheduleNow(
      schedForBob.scheduleRuleId,
      'proj-alpha',
      '2026-12-20T12:05:00.000Z',
    )
    expect(bobOcc.executionStatus).toBe('completed')
    expect(bobOcc.deliveryStatus).toBe('sent')
    expect(bobOcc.executionIdentityId).toBe(identity.identityId)
    expect(boot1.svc.getSchedule(schedForBob.scheduleRuleId)?.schedule.state).toBe('active')

    const aliceOcc = await boot1.svc.triggerProjectScheduleNow(
      schedForAlice.scheduleRuleId,
      'proj-alpha',
      '2026-12-20T12:05:00.000Z',
    )
    expect(aliceOcc.deliveryStatus).toBe('suppressed')
    expect(aliceOcc.reason).toContain('Creator Alice was removed')

    // 2. Uncertain-send hold across restart without auto-replay!
    const driftedSchedule = await boot1.svc.createProjectSchedule({
      projectCode: 'proj-alpha',
      dispatchId: 'alpha-drift-test',
      title: 'Drift Check',
      prompt: 'Check drift',
      timing: { kind: 'every', every_seconds: 120 },
      clientTimeZone: 'UTC',
      recipient: {
        channel: 'feishu',
        appId: FEISHU_APP_ID,
        enterpriseId: FEISHU_TENANT_ID,
        personKey: personKey(BOB_FEISHU),
        memberId: 'member-bob',
        destinationChatId: 'oc_group_alpha',
        destinationType: 'group',
      },
      budget: {
        maxStepsPerRun: 4,
        maxRetriesPerOccurrence: 0,
        maxConsecutiveFailures: 2,
        maxTokensPerRun: 1500,
        maxTokensPerScheduleTotal: 1500,
      },
    }, 'mgr-alice')
    outboundMode = 'uncertain'
    const uncertainOcc = await boot1.svc.triggerProjectScheduleNow(
      driftedSchedule.scheduleRuleId,
      'proj-alpha',
      '2026-12-20T12:10:00.000Z',
    )
    expect(uncertainOcc.executionStatus).toBe('completed')
    expect(uncertainOcc.deliveryStatus).toBe('uncertain')
    const sendCountBeforeRestart = rawSendCalls

    // 3. Restart tenant CloudScheduleService -> uncertain send MUST stay held with ZERO auto-replay!
    await boot1.st.close()
    outboundMode = 'sent'
    const boot2 = await openScheduleService('boot2')
    const afterRestartOcc = boot2.svc.listOccurrences({ scheduleRuleId: driftedSchedule.scheduleRuleId })
      .find(o => o.occurrenceKey === uncertainOcc.occurrenceKey)
    expect(afterRestartOcc?.deliveryStatus).toBe('uncertain')
    expect(rawSendCalls).toBe(sendCountBeforeRestart)

    // Reconcile uncertain occurrence explicitly.
    const reconciled = await boot2.svc.reconcileProjectOccurrence(
      {
        occurrenceKey: uncertainOcc.occurrenceKey,
        action: 'confirm_delivered',
        note: 'Verified in Feishu audit log',
      },
      'proj-alpha',
      'mgr-alice',
    )
    expect(reconciled.occurrence.deliveryStatus).toBe('sent')

    // 4. Independent disablement of project agent execution identity MUST immediately block admission/execution/delivery
    // EVEN WHILE project, target, and recipients remain completely authorized!
    await boot2.svc.disableProjectIdentity({
      identityId: identity.identityId,
      reason: 'Security drill disable',
    }, 'host-admin')
    expect(boot2.svc.getProjectIdentity('proj-alpha')?.effectiveStatus).toBe('disabled')
    const blockedByDisable = await boot2.svc.triggerProjectScheduleNow(
      schedForBob.scheduleRuleId,
      'proj-alpha',
      '2026-12-20T12:15:00.000Z',
    )
    expect(blockedByDisable.executionStatus).toBe('skipped_stopped')
    expect(blockedByDisable.deliveryStatus).toBe('suppressed')
    expect(blockedByDisable.reason?.toLowerCase()).toContain('disabled')

    // Re-enable identity, then advance clock past delegation expiry -> surfaces `renewal_required` & halts new admissions!
    await boot2.svc.enableProjectIdentity({ identityId: identity.identityId }, 'host-admin')
    nowMs = Date.parse('2026-12-20T13:05:00.000Z')
    expect(boot2.svc.getProjectIdentity('proj-alpha')?.effectiveStatus).toBe('renewal_required')
    const blockedByExpiry = await boot2.svc.triggerProjectScheduleNow(
      schedForBob.scheduleRuleId,
      'proj-alpha',
      '2026-12-20T13:06:00.000Z',
    )
    expect(blockedByExpiry.executionStatus).toBe('skipped_stopped')
    expect(blockedByExpiry.deliveryStatus).toBe('suppressed')
    expect(blockedByExpiry.reason?.toLowerCase()).toContain('expired')

    // Host admin renews delegation -> active again!
    const renewed = await boot2.svc.renewProjectIdentity({
      identityId: identity.identityId,
      delegationTtlMs: 7_200_000,
    }, 'host-admin')
    expect(renewed.effectiveStatus).toBe('active')

    // 5. Persisted token circuit breaker (`open_token`) trips and persists across restart!
    runBehavior = 'heavy_tokens'
    // schedForBob maxTokensPerScheduleTotal=600 (100 used): +450=550, then +450=1000 >= 600 trips token breaker.
    const heavy1 = await boot2.svc.triggerProjectScheduleNow(
      schedForBob.scheduleRuleId,
      'proj-alpha',
      '2026-12-20T13:10:00.000Z',
    )
    expect(heavy1.executionStatus).toBe('completed')
    const heavy2 = await boot2.svc.triggerProjectScheduleNow(
      schedForBob.scheduleRuleId,
      'proj-alpha',
      '2026-12-20T13:15:00.000Z',
    )
    expect(heavy2.executionStatus).toBe('completed')
    expect(boot2.svc.getSchedule(schedForBob.scheduleRuleId)?.schedule.circuitBreakerState).toBe('open_token')
    expect(boot2.svc.getSchedule(schedForBob.scheduleRuleId)?.schedule.state).toBe('suspended')

    // 6. Persisted retry circuit breaker (`open_retry`) trips on consecutive failures and persists across restart!
    runBehavior = 'fail'
    await boot2.svc.triggerProjectScheduleNow(
      driftedSchedule.scheduleRuleId,
      'proj-alpha',
      '2026-12-20T13:20:00.000Z',
    )
    await boot2.svc.triggerProjectScheduleNow(
      driftedSchedule.scheduleRuleId,
      'proj-alpha',
      '2026-12-20T13:25:00.000Z',
    )
    expect(boot2.svc.getSchedule(driftedSchedule.scheduleRuleId)?.schedule.circuitBreakerState).toBe('open_retry')
    expect(boot2.svc.getSchedule(driftedSchedule.scheduleRuleId)?.schedule.state).toBe('suspended')

    // Restart and confirm BOTH circuit breakers persisted durably!
    await boot2.st.close()
    const boot3 = await openScheduleService('boot3')
    expect(boot3.svc.getSchedule(schedForBob.scheduleRuleId)?.schedule.circuitBreakerState).toBe('open_token')
    expect(boot3.svc.getSchedule(schedForBob.scheduleRuleId)?.schedule.state).toBe('suspended')
    expect(boot3.svc.getSchedule(driftedSchedule.scheduleRuleId)?.schedule.circuitBreakerState).toBe('open_retry')
    expect(boot3.svc.getSchedule(driftedSchedule.scheduleRuleId)?.schedule.state).toBe('suspended')

    // 7. Recipient-drift rejection + explicit `reapprove_recipient_drift` reconciliation!
    runBehavior = 'ok'
    const driftSched2 = await boot3.svc.createProjectSchedule({
      projectCode: 'proj-alpha',
      dispatchId: 'alpha-drift-reapprove',
      title: 'Drift Reapprove Check',
      prompt: 'Verify drift handling',
      timing: { kind: 'every', every_seconds: 120 },
      clientTimeZone: 'UTC',
      recipient: {
        channel: 'feishu',
        appId: FEISHU_APP_ID,
        enterpriseId: FEISHU_TENANT_ID,
        personKey: personKey(BOB_FEISHU),
        memberId: 'member-bob',
        destinationChatId: 'oc_group_alpha',
        destinationType: 'group',
      },
      budget: {
        maxStepsPerRun: 4,
        maxRetriesPerOccurrence: 1,
        maxConsecutiveFailures: 2,
        maxTokensPerRun: 1500,
        maxTokensPerScheduleTotal: 1500,
      },
    }, 'mgr-alice')
    await boot3.st.close()
    const boot4Ref: { svc?: CloudScheduleService } = {}
    const boot4 = await openScheduleService('boot4', async () => {
      // Simulate schedule recipient configuration drifting AFTER admission, BEFORE delivery!
      if (boot4Ref.svc) {
        await boot4Ref.svc.updateProjectSchedule({
          projectCode: 'proj-alpha',
          scheduleRuleId: driftSched2.scheduleRuleId,
          recipient: {
            channel: 'feishu',
            appId: FEISHU_APP_ID,
            enterpriseId: FEISHU_TENANT_ID,
            personKey: personKey(BOB_FEISHU),
            memberId: 'member-bob',
            destinationChatId: 'oc_group_alpha_v2',
            destinationType: 'group',
          },
        }, 'mgr-alice')
      }
    })
    boot4Ref.svc = boot4.svc
    // Register oc_group_alpha_v2 on ingress so explicit re-approval can deliver to it.
    await ingressRouteStore.syncFeishuGroupRoute({
      tenantId: 'tenant-p2',
      action: 'activate',
      route: {
        routeId: `${FEISHU_APP_ID}:oc_group_alpha_v2`,
        tenantId: 'tenant-p2',
        feishuTenantId: FEISHU_TENANT_ID,
        appId: FEISHU_APP_ID,
        projectCode: 'proj-alpha',
        revisionId: 'rev-alpha-1',
        generation: 2,
        chatId: 'oc_group_alpha_v2',
        botOpenId: 'ou_bot_p2',
        recipientPolicy: 'group_reply',
        groupReadable: true,
        approvers: [],
        enabled: true,
        confirmedByTokenId: 'tok-admin',
        confirmedAt: new Date(nowMs).toISOString(),
        disabledAt: null,
      },
    })
    const driftedOcc = await boot4.svc.triggerProjectScheduleNow(
      driftSched2.scheduleRuleId,
      'proj-alpha',
      '2026-12-20T13:30:00.000Z',
    )
    expect(driftedOcc.executionStatus).toBe('completed')
    expect(driftedOcc.deliveryStatus).toBe('suppressed')
    expect(driftedOcc.reason?.toLowerCase()).toContain('drift')

    // Manager explicitly re-approves recipient drift -> dispatches cleanly!
    const reapproved = await boot4.svc.reconcileProjectOccurrence(
      {
        occurrenceKey: driftedOcc.occurrenceKey,
        action: 'reapprove_recipient_drift',
        note: 'Verified updated project recipients',
      },
      'proj-alpha',
      'mgr-alice',
    )
    expect(reapproved.occurrence.deliveryStatus).toBe('sent')

    // 8. Project target withdrawal immediately suspends active schedules; designated manager can
    //    rebind a non-host-admin suspended schedule to an active target/recipient & resume, while
    //    host-admin emergencyDisableSchedule CANNOT be reactivated by a project manager!
    await boot4.svc.handleLiveRevocation({ kind: 'target_withdrawn', projectCode: 'proj-alpha', targetId: 'proj-alpha-emp' })
    expect(boot4.svc.getSchedule(driftSched2.scheduleRuleId)?.schedule.state).toBe('suspended')
    expect(boot4.svc.getSchedule(driftSched2.scheduleRuleId)?.schedule.stopReason?.toLowerCase()).toContain('withdrawn')

    const reboundResumed = await boot4.svc.updateProjectSchedule({
      projectCode: 'proj-alpha',
      scheduleRuleId: driftSched2.scheduleRuleId,
      targetId: 'proj-alpha-emp',
      title: 'Rebound & Resumed Schedule',
      state: 'active',
    }, 'mgr-alice')
    expect(reboundResumed.state).toBe('active')
    expect(reboundResumed.stopReason).toBeNull()
    expect(reboundResumed.title).toBe('Rebound & Resumed Schedule')

    // Host-admin emergencyDisableSchedule MUST remain unrecoverable by project manager updateProjectSchedule!
    await boot4.svc.emergencyDisableSchedule(driftSched2.scheduleRuleId, 'host-admin', 'Emergency kill switch')
    await expect(boot4.svc.updateProjectSchedule({
      projectCode: 'proj-alpha',
      scheduleRuleId: driftSched2.scheduleRuleId,
      state: 'active',
    }, 'mgr-alice')).rejects.toMatchObject({ code: 'SCHEDULE_ALREADY_STOPPED' })

    // 9. Permanent revocation of project agent identity cannot be re-enabled!
    await boot4.svc.revokeProjectIdentity({
      identityId: identity.identityId,
      reason: 'Decommissioned',
    }, 'host-admin')
    expect(boot4.svc.getProjectIdentity('proj-alpha')?.effectiveStatus).toBe('revoked')
    await expect(boot4.svc.enableProjectIdentity({ identityId: identity.identityId }, 'host-admin')).rejects.toMatchObject({
      code: 'IDENTITY_REVOKED',
    })
  })

  it('upgrades im_cloud_schedules v1 -> v2 atomically, fails closed on v1 downgrade reads, and supports operator-confirmed rollback recovery preserving safety locks', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-p2-migration-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const dbPath = join(root, 'schedules-mig.sqlite')
    const nowDate = () => new Date(Date.parse('2026-12-20T14:00:00.000Z'))

    // 1. Seed a legacy v1 `im_cloud_schedules` database with an older v1 domain spec.
    const v1Spec = {
      ...cloudSchedulesDomainSpec,
      version: 1,
      compatibleVersions: [],
    }
    const seed = await createSqliteStorage(dbPath, 'v1seed')
    const v1Domain = await seed.domains.open(v1Spec)
    const v1RuleId = randomUUID()
    await v1Domain.table('schedules').put(v1RuleId, {
      scheduleRuleId: v1RuleId,
      scheduleServiceId: 'sched-v1-legacy',
      tenantId: 'tenant-mig',
      projectCode: 'proj-mig',
      employeeId: 'proj-mig-emp',
      title: 'Legacy v1 Schedule',
      prompt: 'Legacy daily summary',
      timing: { kind: 'every', every_seconds: 3600 },
      clientTimeZone: 'UTC',
      recipient: {
        channel: 'feishu',
        appId: FEISHU_APP_ID,
        enterpriseId: FEISHU_TENANT_ID,
        personKey: personKey(ALICE_FEISHU),
        memberId: 'mgr-alice',
        destinationChatId: 'oc_mig_dm',
        destinationType: 'p2p',
      },
      stopCondition: { maxRuns: null, endAt: null, stopOnFailure: false },
      state: 'active',
      runCount: 1,
      consecutiveFailures: 0,
      stopReason: null,
      createdByMemberId: 'host-admin',
      updatedByMemberId: 'host-admin',
      stoppedByMemberId: null,
      stoppedAt: null,
      lastOccurrenceAt: null,
      createdAt: '2026-12-20T10:00:00.000Z',
      updatedAt: '2026-12-20T10:00:00.000Z',
    })
    await seed.close()
    // Save verified pre-upgrade v1 backup before v2 upgrade writes.
    const backupV1Path = join(root, 'schedules-v1.backup.sqlite')
    await copyFile(dbPath, backupV1Path)

    // 2. Open under v2 (`CLOUD_SCHEDULES_SCHEMA_VERSION = 2`) -> v1 schedule stays intact, v2 write advances version to 2!
    expect(CLOUD_SCHEDULES_SCHEMA_VERSION).toBe(2)
    const v2Run = await createSqliteStorage(dbPath, 'v2run')
    const v2Domain = await v2Run.domains.open(cloudSchedulesDomainSpec)
    const v2Svc = new CloudScheduleService(
      v2Domain,
      new ScheduleService(v2Run.ctx, {}),
      {
        tenantId: 'tenant-mig',
        isProjectAuthorized: () => true,
        activeEmployeeId: () => 'proj-mig-emp',
        resolveProjectTargetId: p => `${p}-emp`,
        checkRecipientLiveAuthorization: () => ({ allowed: true, revisionId: 'rev-mig-1', generation: 1 }),
        executeScheduledRun: async () => ({ taskId: 't1', sessionId: 's1', replyText: 'ok', stepsUsed: 1, tokensUsed: 20 }),
        sendOutboundMessage: async () => ({ kind: 'uncertain', error: 'Held uncertain delivery' }),
      },
      { now: nowDate, sqlitePath: dbPath, projectDispatcherEnabled: true },
    )
    await v2Svc.reconcileStartup()
    cleanups.push(() => v2Svc.close())
    expect(v2Svc.getSchedule(v1RuleId)?.schedule.title).toBe('Legacy v1 Schedule')

    await v2Svc.setTenantCeilings({ projectSchedulingEnabled: true, minIntervalSeconds: 60 }, 'admin-mig')
    const identity = await v2Svc.provisionProjectIdentity({
      projectCode: 'proj-mig',
      displayName: 'Mig Agent',
      allowedTools: [PROJECT_PLAN_QUERY_TOOL],
      allowedChannels: ['feishu'],
      allowedTargetIds: ['proj-mig-emp'],
      delegationTtlMs: 3_600_000,
    }, 'admin-mig')
    const v2Sched = await v2Svc.createProjectSchedule({
      projectCode: 'proj-mig',
      dispatchId: 'mig-v2-dispatch',
      title: 'Project v2 Schedule',
      prompt: 'Run v2',
      timing: { kind: 'every', every_seconds: 120 },
      clientTimeZone: 'UTC',
      recipient: {
        channel: 'feishu',
        appId: FEISHU_APP_ID,
        enterpriseId: FEISHU_TENANT_ID,
        personKey: personKey(ALICE_FEISHU),
        memberId: 'mgr-alice',
        destinationChatId: 'oc_mig_dm',
        destinationType: 'p2p',
      },
    }, 'mgr-alice')
    // Trigger an uncertain send so rollback recovery preserves uncertain hold!
    const uncOcc = await v2Svc.triggerProjectScheduleNow(
      v2Sched.scheduleRuleId,
      'proj-mig',
      '2026-12-20T14:05:00.000Z',
    )
    expect(uncOcc.deliveryStatus).toBe('uncertain')
    await v2Svc.disableProjectIdentity({ identityId: identity.identityId, reason: 'Locked before rollback' }, 'admin-mig')
    await v2Run.close()

    // 3. Fail-closed downgrade check: older v1 binary MUST fail to open the v2-upgraded database!
    const v1Attempt = await createSqliteStorage(dbPath, 'v1fail')
    await expect(v1Attempt.domains.open(v1Spec)).rejects.toThrow()
    await v1Attempt.close()

    // 4. Operator-confirmed rollback recovery rejects unconfirmed call and succeeds when confirmed, preserving safety locks!
    const recoveredPath = join(root, 'schedules-recovered-v1.sqlite')
    const ledgerPath = join(root, 'schedules-rollback-ledger.json')
    await expect(recoverScheduleStoreForBinaryRollback({
      backupSqlitePath: backupV1Path,
      currentSqlitePath: dbPath,
      outputSqlitePath: recoveredPath,
      carryForwardLedgerPath: ledgerPath,
      operatorConfirmed: false,
    })).rejects.toThrow(/explicit operator confirmation/i)

    const rollbackReport = await recoverScheduleStoreForBinaryRollback({
      backupSqlitePath: backupV1Path,
      currentSqlitePath: dbPath,
      outputSqlitePath: recoveredPath,
      carryForwardLedgerPath: ledgerPath,
      operatorConfirmed: true,
    })
    expect(rollbackReport.restoredSchemaVersion).toBe(1)
    expect(rollbackReport.preservedDisabledIdentityIds).toContain(identity.identityId)
    expect(rollbackReport.preservedUncertainOccurrenceKeys).toContain(uncOcc.occurrenceKey)
    expect(rollbackReport.newerProjectScheduleIdsRequiringReconciliation).toContain(v2Sched.scheduleRuleId)
    expect(rollbackReport.carryForwardLedgerSha256).toMatch(/^[0-9a-f]{64}$/)

    // Now v1 reader opens recoveredPath cleanly AND preserves the v1 schedule!
    const v1After = await createSqliteStorage(recoveredPath, 'v1ok')
    const reopenedV1 = await v1After.domains.open(v1Spec)
    const v1RowAfter = reopenedV1.table('schedules').get(v1RuleId)
    expect(v1RowAfter?.title).toBe('Legacy v1 Schedule')
  })

  it('enforces DingTalk DM-before-group binding, verifies Feishu + DingTalk co-entry to the same Plan/Assets/Activity store, and enforces CLI P2 role restrictions', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-p2-coentry-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const dbPath = join(root, 'coentry.sqlite')
    const workspaceRoot = join(root, 'workspace')
    await mkdir(workspaceRoot, { recursive: true, mode: 0o700 })
    const nowMs = Date.parse('2026-12-20T15:00:00.000Z')
    const nowFn = () => nowMs
    const nowDate = () => new Date(nowMs)

    const { ctx, domains } = await createSqliteStorage(dbPath)
    const dtDomain = await domains.open(cloudDingTalkDomainSpec)
    const projectDomain = await domains.open(cloudProjectWorkspaceDomainSpec)

    const dtStore = new CloudDingTalkStore(
      dtDomain,
      'tenant-p2',
      () => 'Octopus P2 Org',
      projectCode => projectCode === 'proj-alpha',
      { now: nowDate },
    )
    await dtStore.configureRoute({
      clientId: DINGTALK_CLIENT_ID,
      corpId: DINGTALK_CORP_ID,
      enabled: true,
      allowGroupOriginalReply: true,
      proactiveDeliveryQualified: true,
    }, 'host-admin')

    // 1. DingTalk group challenge MUST FAIL CLOSED before 1:1 private DM verification!
    await expect(dtStore.beginGroupChallenge({
      projectCode: 'proj-alpha',
      recipientPolicy: 'group_reply',
      groupReadable: true,
    }, 'host-admin')).rejects.toMatchObject({
      code: 'DM_VERIFICATION_REQUIRED',
      statusCode: 409,
    })

    // Complete 1:1 private DM verification for dt_alice_01 first.
    const dmStart = await dtStore.beginMemberChallenge({
      projectCode: 'proj-alpha',
      memberId: 'mgr-alice',
      label: 'Alice DingTalk',
    }, 'host-admin')
    const dmCode = extractDingTalkParticipantChallengeCode(dmStart.verificationCode)
    expect(dmCode).toBe(dmStart.verificationCode)
    const dmCaptured = await dtStore.captureMemberChallenge({
      clientId: DINGTALK_CLIENT_ID,
      corpId: DINGTALK_CORP_ID,
      conversationId: 'cid_dm_alice',
      chatType: 'p2p',
      senderId: 'dt_alice_01',
      text: `verify ${dmStart.verificationCode}`,
      eventId: 'ev-dm-1',
    })
    expect(dmCaptured.matched).toBe(true)
    const dmConfirmed = await dtStore.confirmMemberChallenge(dmStart.challenge.challengeId, 'host-admin')
    expect(dmConfirmed.grant.status).toBe('active')

    // Now group challenge succeeds cleanly!
    const grpStart = await dtStore.beginGroupChallenge({
      projectCode: 'proj-alpha',
      recipientPolicy: 'group_reply',
      groupReadable: true,
    }, 'host-admin')
    expect(extractDingTalkGroupChallengeCode(grpStart.verificationCode)).toBe(grpStart.verificationCode)
    const grpCap = await dtStore.captureGroupChallenge({
      clientId: DINGTALK_CLIENT_ID,
      corpId: DINGTALK_CORP_ID,
      conversationId: 'cid_group_alpha',
      chatType: 'group',
      senderId: 'dt_alice_01',
      text: `@bot ${grpStart.verificationCode}`,
      botMentioned: true,
      eventId: 'ev-grp-1',
    })
    expect(grpCap.matched).toBe(true)

    // Negative control: revoking DM grant BEFORE group confirmation MUST cause confirmGroupChallenge to fail closed!
    const grpStart2 = await dtStore.beginGroupChallenge({
      projectCode: 'proj-alpha',
      recipientPolicy: 'group_reply',
      groupReadable: true,
    }, 'host-admin')
    await dtStore.captureGroupChallenge({
      clientId: DINGTALK_CLIENT_ID,
      corpId: DINGTALK_CORP_ID,
      conversationId: 'cid_group_alpha_2',
      chatType: 'group',
      senderId: 'dt_alice_01',
      text: `@bot ${grpStart2.verificationCode}`,
      botMentioned: true,
      eventId: 'ev-grp-2',
    })
    // Confirm the first group while DM grant is still active!
    const boundDtGroup = await dtStore.confirmGroupChallenge(grpStart.challenge.challengeId, 'host-admin')
    expect(boundDtGroup.route.conversationId).toBe('cid_group_alpha')

    // Revoke DM grant and confirm grpStart2 fails closed!
    await dtStore.revokeMemberGrant(dmConfirmed.grant.grantId, 'host-admin', 'Revoked before 2nd group bind')
    await expect(dtStore.confirmGroupChallenge(grpStart2.challenge.challengeId, 'host-admin')).rejects.toMatchObject({
      code: 'DM_VERIFICATION_REQUIRED',
      statusCode: 409,
    })

    // Re-verify DM for co-entry evaluation below.
    const dmStart2 = await dtStore.beginMemberChallenge({
      projectCode: 'proj-alpha',
      memberId: 'mgr-alice',
      label: 'Alice DingTalk',
    }, 'host-admin')
    await dtStore.captureMemberChallenge({
      clientId: DINGTALK_CLIENT_ID,
      corpId: DINGTALK_CORP_ID,
      conversationId: 'cid_dm_alice',
      chatType: 'p2p',
      senderId: 'dt_alice_01',
      text: dmStart2.verificationCode,
      eventId: 'ev-dm-2',
    })
    await dtStore.confirmMemberChallenge(dmStart2.challenge.challengeId, 'host-admin')

    // 2. Verified Feishu AND DingTalk group co-entry update the SAME CloudProjectWorkspaceService Plan, Assets, and Activity!
    const registerPath = join(root, 'admin-register-coentry.json')
    const publishRoot = join(root, 'publish-coentry')
    await mkdir(publishRoot, { recursive: true, mode: 0o700 })
    await initAdminRegister({
      registerPath,
      tenantId: 'tenant-p2',
      organizationName: 'Octopus P2 Org',
      firstAdmin: {
        memberId: 'host-admin',
        displayName: 'Host Admin',
        sshPrincipal: 'host-admin@linux',
        authorizedProjects: ['proj-alpha'],
      },
      hostActor: 'it-root',
    })
    const deployDomain = await domains.open(cloudDeploymentDomainSpec)
    const coentryInventory = createLinuxCapabilityInventory({
      tenantId: 'tenant-p2',
      installedTools: [
        ...PRIVATE_PILOT_TOOLS,
        ...PROJECT_MATERIAL_TOOLS,
        PROJECT_PLAN_QUERY_TOOL,
        PROJECT_PLAN_MUTATE_TOOL,
        PROJECT_KB_RETRIEVE_TOOL,
        PROJECT_KB_READ_TOOL,
        PROJECT_ASSET_PULL_TOOL,
        PROJECT_ASSET_PUSH_TOOL,
      ],
      authorizedProjects: ['proj-alpha'],
      availableModelRoutes: [{ provider: 'deepseek-official', model: 'deepseek-v4-flash' }],
      provisionedModelCredentialRefs: ['deepseek-official:default'],
      manifestVersions: V6_CLOUD_RELEASE_MANIFEST_VERSIONS,
      projectsQualified: true,
    })
    const coentryDeployStore = await CloudDeploymentStore.open({
      domain: deployDomain,
      stateDirectory: root,
      publishRoot,
      adminRegisterPath: registerPath,
      getInventory: () => coentryInventory,
      initialSeed: { projectCode: 'proj-alpha' },
      now: nowFn,
    })
    const admKeys = generateDeviceKeyPair()
    const initAdm = await coentryDeployStore.beginFirstAdminEnrollment({
      memberId: 'host-admin',
      deviceLabel: 'Host Admin',
      publicKeyPem: admKeys.publicKeyPem,
    })
    await coentryDeployStore.verifySshChallenge({
      challengeId: initAdm.challengeId,
      tenantId: 'tenant-p2',
      memberId: 'host-admin',
      deviceId: initAdm.deviceId,
      publicKeyFingerprint: initAdm.publicKeyFingerprint,
      nonce: initAdm.nonce,
      verifiedSshPrincipal: 'host-admin@linux',
      sshKeyKind: 'admin_personal',
    })
    const admDone = await coentryDeployStore.completeFirstAdminEnrollment({
      enrollmentId: initAdm.enrollmentId,
      challengeId: initAdm.challengeId,
      signatureBase64: signDeviceProof(admKeys.privateKeyPem, initAdm.proofChallenge),
    })
    const admActor = coentryDeployStore.authenticateAdminSessionToken(admDone.adminSession.sessionToken)
    const aliceKeys = generateDeviceKeyPair()
    const aliceInv = await coentryDeployStore.createInvitation(admActor, {
      intendedMemberId: 'mgr-alice',
      intendedDisplayName: 'Alice',
      authorizedProjects: ['proj-alpha'],
      intendedFeishuPerson: ALICE_FEISHU,
    })
    const aliceClaimed = await coentryDeployStore.claimInvitation({
      inviteCode: aliceInv.inviteCode,
      deviceLabel: 'Alice Mac',
      publicKeyPem: aliceKeys.publicKeyPem,
    })
    await coentryDeployStore.confirmMemberEnrollment(admActor, {
      enrollmentId: aliceClaimed.enrollmentId,
      verificationCode: aliceClaimed.verificationCode,
    })
    const aliceCompleted = await coentryDeployStore.completeMemberEnrollment({
      enrollmentId: aliceClaimed.enrollmentId,
      signatureBase64: signDeviceProof(aliceKeys.privateKeyPem, aliceClaimed.proofChallenge),
    })
    // Publish a real v6 revision for proj-alpha with explicit group projectGrants for IM co-entry!
    const empSrcDir = join(root, 'coentry-emp-src')
    await mkdir(empSrcDir, { recursive: true, mode: 0o700 })
    await writeFile(join(empSrcDir, 'guidelines.md'), '# Alpha Guidelines\nCo-entry workspace.\n', 'utf8')
    const derived = await deriveCloudReleaseFromLocalAuthoring({
      source: {
        kind: 'employee',
        profile: {
          id: 'emp-alpha-coentry',
          name: 'Alpha Assistant',
          responsibility: 'Co-entry project assistant',
          instructions: 'Assist project alpha.',
          defaultModel: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
          capabilities: { allowedTools: [...PRIVATE_PILOT_TOOLS] },
          revision: 1,
        },
      },
      workspaceDir: empSrcDir,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      tenantId: 'tenant-p2',
      projectCode: 'proj-alpha',
      defaultModelRoute: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
      defaultModelCredentialRef: 'deepseek-official:default',
      inventory: coentryInventory,
      projectGrants: {
        private: {
          planQuery: true,
          planMutate: true,
          kbRetrieve: true,
          kbRead: true,
          assetPull: true,
          assetPush: true,
        },
        group: {
          planQuery: true,
          planMutate: true,
          kbRetrieve: true,
          kbRead: true,
          assetPull: true,
          assetPush: true,
        },
      },
    })
    const aliceAuthDev = coentryDeployStore.authenticateDeviceToken(aliceCompleted.deviceToken)
    const subCoentry = await coentryDeployStore.submitPublicationRequest(aliceAuthDev, {
      submissionRequestId: 'sub-coentry-1',
      manifest: derived.manifest,
      files: [...derived.files.entries()].map(([relativePath, content]) => ({
        relativePath,
        content,
      })),
      audienceScope: 'project_members',
    })
    await coentryDeployStore.decidePublicationRequest(admActor, {
      requestId: subCoentry.request.requestId,
      decision: 'approve',
      expectedCandidateRevisionId: subCoentry.request.candidateRevisionId,
      expectedManifestDigest: subCoentry.request.manifestDigest,
      expectedAudienceDigest: subCoentry.request.requestedAudienceDigest,
      expectedAudienceScope: 'project_members',
      autoActivate: true,
    })
    const publishedRevId = subCoentry.revision.revisionId

    const pythonBin = ['/usr/bin/python3', '/opt/homebrew/bin/python3', '/usr/local/bin/python3'].find(p => existsSync(p))
    if (!pythonBin) {
      throw new Error('Expected python3 binary on test host for confined project worker fixture')
    }
    const mockSidecarPath = join(root, 'mock-kb-sidecar.py')
    await writeFile(mockSidecarPath, `import hashlib, json, sys
from pathlib import Path
req = json.loads(sys.stdin.read() or "{}")
cmd = req.get("command")
vault = Path(req.get("vault", "."))
if cmd == "health":
    print(json.dumps({"ok": True}))
elif cmd == "ingest-file":
    src = Path(req["path"])
    raw_dir = vault / "raw"
    raw_dir.mkdir(parents=True, exist_ok=True)
    dst = raw_dir / src.name
    dst.write_bytes(src.read_bytes())
    print(json.dumps({"ok": True, "documentId": req.get("documentId", src.name), "rawRelPath": "raw/" + src.name}))
elif cmd == "passage-search":
    q = req.get("query", "")
    items = []
    for f in sorted((vault / "raw").glob("*")) if (vault / "raw").is_dir() else []:
        txt = f.read_text(encoding="utf-8", errors="replace")
        if q in txt:
            dig = hashlib.sha256(f.read_bytes()).hexdigest()
            items.append({"passageId": "p:" + f.name, "path": "raw/" + f.name, "text": txt, "verification": "source-verified", "sourceRevision": "sha256:" + dig, "score": 1.0})
    print(json.dumps({"ok": True, "items": items}))
else:
    print(json.dumps({"ok": True, "items": []}))
`, 'utf8')

    const projectSvc = new CloudProjectWorkspaceService({
      domain: projectDomain,
      deploymentStore: coentryDeployStore,
      projectsRoot: workspaceRoot,
      kbWorker: { explicitPythonBin: pythonBin, explicitSidecarPath: mockSidecarPath },
      now: nowDate,
    })
    cleanups.push(() => projectSvc.close())

    const aliceFeishuDevice = {
      tenantId: 'tenant-p2',
      organizationName: 'Octopus P2 Org',
      memberId: 'mgr-alice',
      displayName: 'Alice',
      role: 'member' as const,
      deviceId: 'im-session:feishu:ou_alice_p2',
      deviceLabel: 'Feishu Group Session',
      publicKeyFingerprint: 'im-session-feishu',
      authorizedProjects: ['proj-alpha'],
      feishuPerson: ALICE_FEISHU,
    }
    const aliceDingTalkDevice = {
      ...aliceFeishuDevice,
      deviceId: 'im-session:dingtalk:dt_alice_01',
      deviceLabel: 'DingTalk Group Session',
      publicKeyFingerprint: 'im-session-dingtalk',
    }

    const feishuGroupCoentryCtx = {
      channel: 'feishu' as const,
      audience: 'group' as const,
      personKey: personKey(ALICE_FEISHU),
      linkedMemberId: 'mgr-alice',
      groupReadable: true,
      chatId: 'oc_group_alpha',
      verifyLive: () => ({ allowed: true as const }),
    }
    const dtGroupCoentryCtx = {
      channel: 'dingtalk' as const,
      audience: 'group' as const,
      personKey: dingTalkPersonKey(DINGTALK_CLIENT_ID, DINGTALK_CORP_ID, 'dt_alice_01'),
      linkedMemberId: 'mgr-alice',
      groupReadable: true,
      chatId: 'cid_group_alpha',
      verifyLive: () => ({ allowed: true as const }),
    }

    // Feishu group adds a plan item AND pushes an asset!
    const addCmd = parseImProjectCoentryCommand('新增计划：撰写湿地保护月报 | 状态：进行中')
    expect(addCmd?.kind).toBe('plan_add')
    const feishuAddReply = await executeImProjectCoentryCommand({
      projectWorkspace: projectSvc,
      device: aliceFeishuDevice,
      projectCode: 'proj-alpha',
      deliveryKey: 'im:feishu:add-plan-1',
      channel: 'feishu',
      command: addCmd! as Exclude<NonNullable<typeof addCmd>, { readonly kind: 'select_project' }>,
      imCoentryCtx: feishuGroupCoentryCtx,
    })
    expect(feishuAddReply).toContain('撰写湿地保护月报')

    const pushCmd = parseImProjectCoentryCommand('/asset push notes/feishu-meeting.md | # Meeting Notes\nWetland milestone confirmed.')
    expect(pushCmd?.kind).toBe('asset_push')
    const feishuPushReply = await executeImProjectCoentryCommand({
      projectWorkspace: projectSvc,
      device: aliceFeishuDevice,
      projectCode: 'proj-alpha',
      deliveryKey: 'im:feishu:push-asset-1',
      channel: 'feishu',
      command: pushCmd! as Exclude<NonNullable<typeof pushCmd>, { readonly kind: 'select_project' }>,
      imCoentryCtx: feishuGroupCoentryCtx,
    })
    expect(feishuPushReply).toContain('notes/feishu-meeting.md')
    expect(feishuPushReply).toContain('(v1')

    // Real CloudProjectWorkspaceService + KB: Feishu & DingTalk human IM co-entry IMMEDIATELY see
    // the shared asset, can read it, search it in KB, and push a v2 update without 409 ASSET_CONFLICT!
    const feishuListAssetsReply = await executeImProjectCoentryCommand({
      projectWorkspace: projectSvc,
      device: aliceFeishuDevice,
      projectCode: 'proj-alpha',
      deliveryKey: 'im:feishu:list-assets-1',
      channel: 'feishu',
      command: { kind: 'assets_list' },
      imCoentryCtx: feishuGroupCoentryCtx,
    })
    expect(feishuListAssetsReply).toContain('notes/feishu-meeting.md')
    expect(feishuListAssetsReply).toContain('(v1')

    const dtKbSearchV1 = await executeImProjectCoentryCommand({
      projectWorkspace: projectSvc,
      device: aliceDingTalkDevice,
      projectCode: 'proj-alpha',
      deliveryKey: 'im:dingtalk:kb-1',
      channel: 'dingtalk',
      command: { kind: 'kb_search', query: 'Wetland milestone' },
      imCoentryCtx: dtGroupCoentryCtx,
    })
    expect(dtKbSearchV1).toContain('Wetland milestone confirmed.')

    const dtPushV2Reply = await executeImProjectCoentryCommand({
      projectWorkspace: projectSvc,
      device: aliceDingTalkDevice,
      projectCode: 'proj-alpha',
      deliveryKey: 'im:dingtalk:push-asset-v2',
      channel: 'dingtalk',
      command: {
        kind: 'asset_push',
        relativePath: 'notes/feishu-meeting.md',
        content: '# Meeting Notes v2\nDingTalk updated hydrology threshold.',
      },
      imCoentryCtx: dtGroupCoentryCtx,
    })
    expect(dtPushV2Reply).toContain('notes/feishu-meeting.md')
    expect(dtPushV2Reply).toContain('(v2')

    const feishuReadV2 = await executeImProjectCoentryCommand({
      projectWorkspace: projectSvc,
      device: aliceFeishuDevice,
      projectCode: 'proj-alpha',
      deliveryKey: 'im:feishu:read-asset-v2',
      channel: 'feishu',
      command: { kind: 'asset_read', relativePath: 'notes/feishu-meeting.md' },
      imCoentryCtx: feishuGroupCoentryCtx,
    })
    expect(feishuReadV2).toContain('hydrology threshold')

    const feishuKbV2 = await executeImProjectCoentryCommand({
      projectWorkspace: projectSvc,
      device: aliceFeishuDevice,
      projectCode: 'proj-alpha',
      deliveryKey: 'im:feishu:kb-v2',
      channel: 'feishu',
      command: { kind: 'kb_search', query: 'hydrology threshold' },
      imCoentryCtx: feishuGroupCoentryCtx,
    })
    expect(feishuKbV2).toContain('hydrology threshold')

    // Plan line 57 invariant: Published employee/model execution MUST STILL enforce pinnedAssetDigests!
    const empCtxWithoutNewVaultAsset = {
      revisionId: publishedRevId,
      audience: 'group' as const,
      seatId: 'lead',
      pinnedAssetDigests: new Set<string>(derived.manifest.files.map(f => f.sha256.toLowerCase())),
      sourceChannel: 'feishu' as const,
      imChannelParticipant: {
        channel: 'feishu' as const,
        personKey: personKey(ALICE_FEISHU),
        linkedMemberId: 'mgr-alice',
        verifyLive: () => ({ allowed: true as const }),
      },
    }
    expect(projectSvc.listAssets(aliceFeishuDevice, {
      projectCode: 'proj-alpha',
      employeeCtx: empCtxWithoutNewVaultAsset,
    })).toHaveLength(0)
    await expect(projectSvc.downloadAssetChunk(aliceFeishuDevice, {
      projectCode: 'proj-alpha',
      relativePath: 'notes/feishu-meeting.md',
      offset: 0,
      employeeCtx: empCtxWithoutNewVaultAsset,
    })).rejects.toMatchObject({ code: 'ASSET_OUTSIDE_PINNED_SNAPSHOT' })
    const empKbRes = await projectSvc.retrieveKb(aliceFeishuDevice, {
      projectCode: 'proj-alpha',
      query: 'hydrology threshold',
      layer: 'raw',
      employeeCtx: empCtxWithoutNewVaultAsset,
    })
    expect(empKbRes.hits).toHaveLength(0)
    // Combining employeeCtx and imCoentryCtx MUST fail closed!
    expect(() => projectSvc.listAssets(aliceFeishuDevice, {
      projectCode: 'proj-alpha',
      employeeCtx: empCtxWithoutNewVaultAsset,
      imCoentryCtx: feishuGroupCoentryCtx,
    })).toThrow(/Cannot combine employeeCtx and imCoentryCtx/)

    // Bound group with groupReadable=false MUST fail closed on /assets, /asset read, and /kb!
    const nonReadableGroupCtx = { ...feishuGroupCoentryCtx, groupReadable: false }
    await expect(executeImProjectCoentryCommand({
      projectWorkspace: projectSvc,
      device: aliceFeishuDevice,
      projectCode: 'proj-alpha',
      deliveryKey: 'im:feishu:list-denied',
      channel: 'feishu',
      command: { kind: 'assets_list' },
      imCoentryCtx: nonReadableGroupCtx,
    })).rejects.toMatchObject({ code: 'GROUP_READ_DISABLED' })
    await expect(executeImProjectCoentryCommand({
      projectWorkspace: projectSvc,
      device: aliceFeishuDevice,
      projectCode: 'proj-alpha',
      deliveryKey: 'im:feishu:kb-denied',
      channel: 'feishu',
      command: { kind: 'kb_search', query: 'hydrology' },
      imCoentryCtx: nonReadableGroupCtx,
    })).rejects.toMatchObject({ code: 'GROUP_READ_DISABLED' })

    // Narrow-audience Desktop asset MUST remain hidden from bound group /assets, /asset read, /kb, and overwrite!
    const narrowBytes = Buffer.from('# Narrow Secret\nRestricted donor contact sheet.\n', 'utf8')
    const narrowSha = createHash('sha256').update(narrowBytes).digest('hex')
    const narrowUpload = await projectSvc.beginAssetUpload(aliceAuthDev, {
      projectCode: 'proj-alpha',
      relativePath: 'notes/narrow-secret.md',
      mediaType: 'text/markdown',
      expectedByteLength: narrowBytes.length,
      expectedSha256: narrowSha,
      expectedBaseDigest: null,
      destinationAudienceScope: 'narrow',
      disclosure: {
        origin: 'local_authored',
        containsPersonalConnectorOutput: false,
        locallyModifiedContinuation: false,
        sourceAudienceScope: 'narrow',
        sourceOrigins: [{ projectCode: 'proj-alpha', audienceScope: 'narrow' }],
        sourceDigests: [],
      },
    })
    await projectSvc.uploadAssetChunk(aliceAuthDev, {
      projectCode: 'proj-alpha',
      uploadId: narrowUpload.uploadId,
      offset: 0,
      dataBase64: narrowBytes.toString('base64'),
    })
    await projectSvc.commitAssetUpload(aliceAuthDev, {
      projectCode: 'proj-alpha',
      uploadId: narrowUpload.uploadId,
      expectedBaseDigest: null,
      operationId: 'op-narrow-secret-1',
    })
    const groupAssetsAfterNarrow = await executeImProjectCoentryCommand({
      projectWorkspace: projectSvc,
      device: aliceFeishuDevice,
      projectCode: 'proj-alpha',
      deliveryKey: 'im:feishu:list-no-narrow',
      channel: 'feishu',
      command: { kind: 'assets_list' },
      imCoentryCtx: feishuGroupCoentryCtx,
    })
    expect(groupAssetsAfterNarrow).toContain('notes/feishu-meeting.md')
    expect(groupAssetsAfterNarrow).not.toContain('notes/narrow-secret.md')
    const groupKbNarrow = await executeImProjectCoentryCommand({
      projectWorkspace: projectSvc,
      device: aliceFeishuDevice,
      projectCode: 'proj-alpha',
      deliveryKey: 'im:feishu:kb-no-narrow',
      channel: 'feishu',
      command: { kind: 'kb_search', query: 'Restricted donor' },
      imCoentryCtx: feishuGroupCoentryCtx,
    })
    expect(groupKbNarrow).toContain('未命中')
    await expect(executeImProjectCoentryCommand({
      projectWorkspace: projectSvc,
      device: aliceFeishuDevice,
      projectCode: 'proj-alpha',
      deliveryKey: 'im:feishu:read-narrow-denied',
      channel: 'feishu',
      command: { kind: 'asset_read', relativePath: 'notes/narrow-secret.md' },
      imCoentryCtx: feishuGroupCoentryCtx,
    })).rejects.toMatchObject({ code: 'AUDIENCE_SCOPE_DENIED' })
    // Verified private DM of enrolled human CAN see narrow asset!
    const dmListAssets = await executeImProjectCoentryCommand({
      projectWorkspace: projectSvc,
      device: aliceFeishuDevice,
      projectCode: 'proj-alpha',
      deliveryKey: 'im:feishu:dm-list-narrow',
      channel: 'feishu',
      command: { kind: 'assets_list' },
      imCoentryCtx: { ...feishuGroupCoentryCtx, audience: 'private', groupReadable: true },
    })
    expect(dmListAssets).toContain('notes/narrow-secret.md')

    // DingTalk bound group reads the EXACT SAME Plan & Assets and marks the Feishu-created item DONE!
    const planNow = projectSvc.queryPlan(aliceAuthDev, { projectCode: 'proj-alpha' })
    expect(planNow.items).toHaveLength(1)
    const itemId = planNow.items[0]!.itemId

    const dtDoneCmd = parseImProjectCoentryCommand(`完成计划：${itemId}`)
    expect(dtDoneCmd?.kind).toBe('plan_update')
    const dtDoneReply = await executeImProjectCoentryCommand({
      projectWorkspace: projectSvc,
      device: aliceDingTalkDevice,
      projectCode: 'proj-alpha',
      deliveryKey: 'im:dingtalk:done-plan-1',
      channel: 'dingtalk',
      command: dtDoneCmd! as Exclude<NonNullable<typeof dtDoneCmd>, { readonly kind: 'select_project' }>,
      imCoentryCtx: dtGroupCoentryCtx,
    })
    expect(dtDoneReply).toContain('done')

    // Desktop read confirms unified Plan, Assets (v2), KB, and Activity with both feishu and dingtalk channel attribution!
    const unifiedPlan = projectSvc.queryPlan(aliceAuthDev, { projectCode: 'proj-alpha' })
    expect(unifiedPlan.items[0]?.status).toBe('done')
    const unifiedAssets = projectSvc.listAssets(aliceAuthDev, { projectCode: 'proj-alpha' })
    const meetingAsset = unifiedAssets.find(a => a.relativePath === 'notes/feishu-meeting.md')
    expect(meetingAsset?.versions).toHaveLength(2)
    const unifiedActivity = projectSvc.listActivity(aliceAuthDev, { projectCode: 'proj-alpha', limit: 20 })
    expect(unifiedActivity.some(ev => ev.sourceChannel === 'feishu')).toBe(true)
    expect(unifiedActivity.some(ev => ev.sourceChannel === 'dingtalk')).toBe(true)

    // 3. CLI P2 exit-3 role-restriction guard rejects ALL P2 privileged mutation verbs locally!
    const p2MutVerbs = [
      'project-schedule-create',
      'project-schedule-update',
      'project-schedule-stop',
      'project-schedule-trigger',
      'project-schedule-reconcile',
      'project-identity-provision',
      'project-identity-rotate',
      'project-identity-renew',
      'project-identity-disable',
      'project-identity-revoke',
      'schedule-ceilings-set',
      'schedule-emergency-disable',
    ]
    for (const verb of p2MutVerbs) {
      await expect(
        runCloudCliCommand(ctx, { credentialScope: 'im-cloud-cli' }, [verb]),
        `CLI verb '${verb}' should fail with exitCode 3`,
      ).rejects.toMatchObject({ exitCode: 3, code: 'CLI_ROLE_RESTRICTED' })
    }
  }, 30_000)

  it('exercises all IM co-entry command parser forms and executor branches across empty, populated, KB, asset media types, and activity views', async () => {
    // Parser variants
    expect(parseImProjectCoentryCommand('   ')).toBeNull()
    expect(parseImProjectCoentryCommand('just normal conversation')).toBeNull()
    expect(parseImProjectCoentryCommand('[项目:proj-alpha] /plan')).toEqual({ kind: 'plan_query', projectCode: 'proj-alpha' })
    expect(parseImProjectCoentryCommand('[project:proj-alpha] /assets')).toEqual({ kind: 'assets_list', projectCode: 'proj-alpha' })
    expect(parseImProjectCoentryCommand('project:proj-alpha /activity')).toEqual({ kind: 'activity_list', projectCode: 'proj-alpha' })
    expect(parseImProjectCoentryCommand('project:-bad /plan')).toBeNull()
    expect(parseImProjectCoentryCommand('/project proj-beta')).toEqual({ kind: 'select_project', projectCode: 'proj-beta' })
    expect(parseImProjectCoentryCommand('切换项目：proj-beta')).toEqual({ kind: 'select_project', projectCode: 'proj-beta' })
    expect(parseImProjectCoentryCommand('/plan')).toEqual({ kind: 'plan_query' })
    expect(parseImProjectCoentryCommand('/plan add | |')).toBeNull()
    expect(parseImProjectCoentryCommand('[project:p1] /plan add Alpha | status:review | desc:Detailed note | extra')).toEqual({
      kind: 'plan_add',
      projectCode: 'p1',
      title: 'Alpha',
      status: 'review',
      description: 'Detailed note',
    })
    expect(parseImProjectCoentryCommand('[project:p1] /plan done card-1')).toEqual({
      kind: 'plan_update',
      projectCode: 'p1',
      itemId: 'card-1',
      status: 'done',
    })
    expect(parseImProjectCoentryCommand('/plan update card-1 nonsense')).toBeNull()
    expect(parseImProjectCoentryCommand('[project:p1] /plan update card-1 status:blocked | title:Renamed Card')).toEqual({
      kind: 'plan_update',
      projectCode: 'p1',
      itemId: 'card-1',
      status: 'blocked',
      title: 'Renamed Card',
    })
    expect(parseImProjectCoentryCommand('/plan update card-1 title:Only Title')).toEqual({
      kind: 'plan_update',
      itemId: 'card-1',
      title: 'Only Title',
    })
    expect(parseImProjectCoentryCommand('/assets')).toEqual({ kind: 'assets_list' })
    expect(parseImProjectCoentryCommand('/asset read notes/summary.md')).toEqual({
      kind: 'asset_read',
      relativePath: 'notes/summary.md',
    })
    expect(parseImProjectCoentryCommand('  /asset read   notes/summary.md   ')).toEqual({
      kind: 'asset_read',
      relativePath: 'notes/summary.md',
    })
    expect(parseImProjectCoentryCommand('[project:p1] 读取资产：notes/summary.md')).toEqual({
      kind: 'asset_read',
      projectCode: 'p1',
      relativePath: 'notes/summary.md',
    })
    expect(parseImProjectCoentryCommand('[project:p1]  读取资产：  notes/summary.md  ')).toEqual({
      kind: 'asset_read',
      projectCode: 'p1',
      relativePath: 'notes/summary.md',
    })
    expect(parseImProjectCoentryCommand('/asset read   ')).toBeNull()
    expect(parseImProjectCoentryCommand('读取资产：   ')).toBeNull()
    expect(parseImProjectCoentryCommand('[project:p1] /asset push a/b.json | {"k":1}')).toEqual({
      kind: 'asset_push',
      projectCode: 'p1',
      relativePath: 'a/b.json',
      content: '{"k":1}',
    })
    expect(parseImProjectCoentryCommand('/asset push   | body')).toBeNull()
    expect(parseImProjectCoentryCommand('[project:p1] /kb wetland threshold')).toEqual({
      kind: 'kb_search',
      projectCode: 'p1',
      query: 'wetland threshold',
    })
    expect(parseImProjectCoentryCommand('/plan add Simple Title')).toEqual({
      kind: 'plan_add',
      title: 'Simple Title',
    })
    expect(parseImProjectCoentryCommand('/plan update card-1 status:done')).toEqual({
      kind: 'plan_update',
      itemId: 'card-1',
      status: 'done',
    })
    expect(parseImProjectCoentryCommand('/kb simple query')).toEqual({
      kind: 'kb_search',
      query: 'simple query',
    })
    expect(parseImProjectCoentryCommand('/kb   ')).toBeNull()
    expect(parseImProjectCoentryCommand('/activity')).toEqual({ kind: 'activity_list' })

    // Executor branches using a minimal deterministic CloudProjectWorkspaceService stub
    let planItems: Array<{
      itemId: string
      title: string
      description: string
      status: 'todo' | 'in_progress' | 'blocked' | 'review' | 'done'
      assigneeLabel: string | null
    }> = []
    let planRev = 0
    const assetsMap = new Map<string, { relativePath: string; currentDigest: string; versions: { versionNumber: number }[] }>()
    const activityRows: Array<{ seq: number; sourceChannel?: 'desktop' | 'feishu' | 'dingtalk' | 'project_schedule'; summary: string; actorMemberId: string }> = []
    let kbHits: Array<{ path: string; sourceDigest: string; text: string }> = []
    let returnEmptyItemsOnAdd = false
    let returnMissingCardOnUpdate = false

    const stubWs = {
      queryPlan: () => ({ projectCode: 'proj-z', revision: planRev, items: planItems }),
      mutatePlan: async (_dev: unknown, req: { operations: Array<{ kind: string; title?: string; itemId?: string; status?: 'todo' | 'in_progress' | 'blocked' | 'review' | 'done'; description?: string }> }) => {
        planRev += 1
        const op = req.operations[0]!
        if (op.kind === 'add_item') {
          if (returnEmptyItemsOnAdd) return { projectCode: 'proj-z', revision: planRev, items: [] }
          const next = {
            itemId: `card-${planRev}`,
            title: op.title ?? 'Untitled',
            description: op.description ?? '',
            status: op.status ?? 'todo',
            assigneeLabel: planRev === 1 ? 'Alice' : null,
          }
          planItems = [...planItems, next]
        } else if (op.kind === 'update_item') {
          if (returnMissingCardOnUpdate) return { projectCode: 'proj-z', revision: planRev, items: [] }
          planItems = planItems.map(it => (it.itemId === op.itemId
            ? { ...it, ...(op.status ? { status: op.status } : {}), ...(op.title ? { title: op.title } : {}) }
            : it))
        }
        return { projectCode: 'proj-z', revision: planRev, items: planItems }
      },
      recordImCoentryActivity: async (entry: { channel: 'feishu' | 'dingtalk'; actorMemberId: string; summary: string }) => {
        activityRows.push({
          seq: activityRows.length + 1,
          sourceChannel: entry.channel,
          summary: entry.summary,
          actorMemberId: entry.actorMemberId,
        })
      },
      listAssets: () => [...assetsMap.values()],
      downloadAssetChunk: async (_dev: unknown, req: { relativePath: string }) => ({
        relativePath: req.relativePath,
        sha256: 'b'.repeat(64),
        dataBase64: Buffer.from(req.relativePath === 'large.txt' ? 'truncated-prefix' : 'complete-body', 'utf8').toString('base64'),
        eof: req.relativePath !== 'large.txt',
      }),
      beginAssetUpload: async (_dev: unknown, req: { relativePath: string; expectedSha256: string }) => ({
        uploadId: `${req.relativePath}::${req.expectedSha256}`,
      }),
      uploadAssetChunk: async () => ({}),
      commitAssetUpload: async (_dev: unknown, req: { uploadId: string }) => {
        const [relPath, sha] = req.uploadId.split('::')
        const prev = assetsMap.get(relPath!)
        const versions = [...(prev?.versions ?? []), { versionNumber: (prev?.versions.length ?? 0) + 1 }]
        const rec = { relativePath: relPath!, currentDigest: sha!, versions }
        assetsMap.set(relPath!, rec)
        return { asset: rec }
      },
      retrieveKb: async () => ({ hits: kbHits }),
      listActivity: () => activityRows,
    }

    const fakeDevice = {
      tenantId: 't-stub',
      organizationName: 'Stub NGO',
      memberId: 'mgr-alice',
      displayName: 'Alice Manager',
      deviceId: randomUUID(),
      deviceLabel: 'Alice Device',
      publicKeyFingerprint: 'f'.repeat(64),
      role: 'member' as const,
      authorizedProjects: ['proj-z'],
      isDesignatedManagerForProjects: ['proj-z'],
      membershipAuthSeq: 1,
      feishuPerson: null,
    }
    const fakeCoentryCtx = {
      channel: 'feishu' as const,
      audience: 'group' as const,
      personKey: 'feishu:cli:ent:open_id:ou_alice',
      linkedMemberId: 'mgr-alice',
      groupReadable: true,
      verifyLive: () => ({ allowed: true as const }),
    }
    const runExec = (
      command: Exclude<NonNullable<ReturnType<typeof parseImProjectCoentryCommand>>, { readonly kind: 'select_project' }>,
      channel: 'feishu' | 'dingtalk' = 'feishu',
    ) => executeImProjectCoentryCommand({
      command,
      projectCode: 'proj-z',
      deliveryKey: `dk:${channel}:${command.kind}:${Math.random()}`,
      channel,
      device: fakeDevice,
      imCoentryCtx: { ...fakeCoentryCtx, channel },
      projectWorkspace: stubWs as never,
    })

    // Empty Plan / Assets / Activity / KB
    expect(await runExec({ kind: 'plan_query' })).toContain('当前暂无计划卡片')
    expect(await runExec({ kind: 'assets_list' })).toContain('暂无可见资产')
    expect(await runExec({ kind: 'activity_list' })).toContain('暂无共享项目动态')
    expect(await runExec({ kind: 'kb_search', query: 'none' })).toContain('未命中')

    // Populate Plan (with description/status, without description/status, and fallback empty added)
    expect(await runExec({ kind: 'plan_add', title: 'Task One', description: 'Desc', status: 'in_progress' })).toContain('Task One')
    expect(await runExec({ kind: 'plan_add', title: 'Task Two' }, 'dingtalk')).toContain('Task Two')
    returnEmptyItemsOnAdd = true
    expect(await runExec({ kind: 'plan_add', title: 'Ghost Add' })).toContain('Ghost Add')
    returnEmptyItemsOnAdd = false
    expect(await runExec({ kind: 'plan_query' })).toContain('Alice')

    // Plan update with status, title-only, and missing card fallback
    expect(await runExec({ kind: 'plan_update', itemId: 'card-1', status: 'done', title: 'Task One Done' })).toContain('Task One Done')
    expect(await runExec({ kind: 'plan_update', itemId: 'card-2', title: 'Task Two Renamed' })).toContain('Task Two Renamed')
    returnMissingCardOnUpdate = true
    expect(await runExec({ kind: 'plan_update', itemId: 'missing-card' })).toContain('[updated]')
    returnMissingCardOnUpdate = false

    // Assets push across .json, .csv, .txt, .md + update existing + listAssets non-empty
    expect(await runExec({ kind: 'asset_push', relativePath: 'a.json', content: '{}' })).toContain('a.json')
    expect(await runExec({ kind: 'asset_push', relativePath: 'b.csv', content: 'a,b' })).toContain('b.csv')
    expect(await runExec({ kind: 'asset_push', relativePath: 'c.txt', content: 'hi' })).toContain('c.txt')
    expect(await runExec({ kind: 'asset_push', relativePath: 'd.md', content: '# v1' })).toContain('(v1')
    expect(await runExec({ kind: 'asset_push', relativePath: 'd.md', content: '# v2' })).toContain('(v2')
    expect(await runExec({ kind: 'assets_list' })).toContain('d.md')
    const fullReadReply = await runExec({ kind: 'asset_read', relativePath: 'd.md' })
    expect(fullReadReply).toContain('complete-body')
    expect(fullReadReply).not.toContain('内容已截断')
    const truncatedReadReply = await runExec({ kind: 'asset_read', relativePath: 'large.txt' })
    expect(truncatedReadReply).toContain('truncated-prefix')
    expect(truncatedReadReply).toContain('内容已截断')

    // KB search hit + Activity with explicit & omitted sourceChannel
    kbHits = [{ path: 'd.md', sourceDigest: 'a'.repeat(64), text: 'Wetland\nline2' }]
    expect(await runExec({ kind: 'kb_search', query: 'wetland' })).toContain('Wetland line2')
    activityRows.push({ seq: 99, summary: 'Desktop edit', actorMemberId: 'bob' })
    const actReply = await runExec({ kind: 'activity_list', limit: 10 })
    expect(actReply).toContain('[desktop]')
    expect(actReply).toContain('[feishu]')
  })
})
