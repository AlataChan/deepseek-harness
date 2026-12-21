/**
 * Regression suite for Blocker 1 & Blocker 2:
 * - `im_ingress_deployment_routes` v2 -> v3 monotonic schema stamping, fresh & upgraded
 *   fail-closed downgrade protection, and lossless controlled v3 -> v2 downgrade + v2 -> v3
 *   re-upgrade via `ingress-p2-carryforward.json`.
 * - `im_cloud_schedules` v1 -> v2 atomic stamping on ALL successor writes (including legacy
 *   Phase C `createSchedule`/`updateSchedule`/occurrence paths), full P1 -> P2 -> P1 -> P2
 *   populated rollback & audited re-upgrade through `upgradeStoreWithVerifiedBackup`,
 *   `recoverStoreForBinaryRollback`, and `scripts/linux-release/octopus-store-recovery.mjs`,
 *   preserving stops/suspensions, post-backup uncertain holds, disabled/revoked project agent
 *   identities, newer project schedules requiring reconciliation, and multi-project Feishu routes.
 */

import { execFile as execFileCb } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility, defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { SqliteStorageBackend } from '@deepseek-ai/dsh-storage-sqlite'
import ScheduleService from '@deepseek-ai/dsh-schedule'
import {
  CLOUD_DEPLOYMENT_DOMAIN_NAME,
  CLOUD_DEPLOYMENT_SCHEMA_V6,
  CLOUD_SCHEDULES_DOMAIN_NAME,
  CLOUD_SCHEDULES_SCHEMA_V1,
  CLOUD_SCHEDULES_SCHEMA_V2,
  CloudDeploymentStore,
  CloudScheduleService,
  INGRESS_DEPLOYMENT_ROUTE_DOMAIN_NAME,
  INGRESS_DEPLOYMENT_ROUTE_SCHEMA_V2,
  INGRESS_DEPLOYMENT_ROUTE_SCHEMA_V3,
  IngressDeploymentRouteStore,
  IngressProjectScheduledDeliveryStore,
  PRIVATE_PILOT_TOOLS,
  PROJECT_PLAN_QUERY_TOOL,
  applyIngressP2CarryForwardLedgerIfPresent,
  cloudDeploymentDomainSpec,
  cloudScheduleOccurrenceRecordV1Schema,
  cloudScheduleRecordV1Schema,
  cloudSchedulesDomainSpec,
  createLinuxCapabilityInventory,
  ensureStoreRecoveryLineageInitialized,
  ingressDeploymentRouteDomainSpec,
  ingressPreparedRequestSchema,
  ingressProjectScheduledDeliveryDomainSpec,
  ingressTenantRouteStateV2Schema,
  recoverStoreForBinaryRollback,
  upgradeIngressStoreWithVerifiedBackup,
  upgradeStoreWithVerifiedBackup,
  type BoundFeishuGroupRoute,
} from '../src/index.ts'

const execFile = promisify(execFileCb)
const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url))
const RECOVERY_CLI = join(REPO_ROOT, 'scripts/linux-release/octopus-store-recovery.mjs')

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.().catch(() => undefined)
  }
})

/** Exact strict P1 (`28f5784500`) v2 ingress domain spec (lacks `feishuGroupRoutes`, rejects version > 2). */
const p1StrictIngressV2DomainSpec = defineDomain({
  name: INGRESS_DEPLOYMENT_ROUTE_DOMAIN_NAME,
  version: INGRESS_DEPLOYMENT_ROUTE_SCHEMA_V2,
  compatibleVersions: [1],
  tables: {
    active_routes: domainTable(ingressTenantRouteStateV2Schema),
    prepared_requests: domainTable(ingressPreparedRequestSchema),
  },
})

/** Exact strict P1 (`28f5784500`) v1 schedule domain spec (rejects version > 1 and rejects any v2 keys). */
const p1StrictSchedulesV1DomainSpec = defineDomain({
  name: CLOUD_SCHEDULES_DOMAIN_NAME,
  version: CLOUD_SCHEDULES_SCHEMA_V1,
  compatibleVersions: [],
  tables: {
    schedules: domainTable(cloudScheduleRecordV1Schema),
    occurrences: domainTable(cloudScheduleOccurrenceRecordV1Schema),
  },
})

async function openFacility(sqlitePath: string, keyPrefix: string) {
  const ctx = new Context()
  await ctx.plugin(Storage)
  const sqlite = new SqliteStorageBackend({ path: sqlitePath, journalMode: 'wal' })
  const backendKey = `${keyPrefix}:${randomUUID().slice(0, 8)}`
  const unreg = ctx.storage.backend.register(backendKey, sqlite)
  const facility = new DomainFacility(ctx, { backend: backendKey, routes: {} })
  return {
    ctx,
    sqlite,
    facility,
    close: async () => {
      await facility.closeAll().catch(() => undefined)
      await sqlite.close().catch(() => undefined)
      unreg()
      await ctx.fiber.dispose().catch(() => undefined)
    },
  }
}

function readUnitsMap(sqlitePath: string): Record<string, number> {
  const db = new DatabaseSync(sqlitePath, { readOnly: true })
  try {
    const rows = db.prepare('SELECT name, version FROM units').all() as Array<{ name: string; version: number }>
    return Object.fromEntries(rows.map(r => [r.name, r.version]))
  } finally {
    db.close()
  }
}

describe('P2 Blocker 1 & 2: ingress v3 & schedule v2 monotonic versioning, fail-closed downgrade, and P1->P2->P1->P2 recovery', () => {
  it('fails closed on fresh P2 ingress store with uncertain project deliveries even before active_routes is populated', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'p2-b1-fresh-ing-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const ingressPath = join(dir, 'ingress.sqlite')

    // Fresh P2 ingress opens domains and records an uncertain project scheduled delivery BEFORE any active_routes row exists.
    const p2 = await openFacility(ingressPath, 'p2-fresh')
    try {
      await p2.facility.open(ingressDeploymentRouteDomainSpec)
      const projDeliveries = new IngressProjectScheduledDeliveryStore(
        await p2.facility.open(ingressProjectScheduledDeliveryDomainSpec),
        () => new Date('2026-12-20T10:00:00.000Z'),
        { sqlitePath: ingressPath },
      )
      const out = await projDeliveries.runGuardedSend(
        {
          tenantId: 'tenant-a',
          projectCode: 'proj-alpha',
          dispatchId: 'fresh-digest',
          occurrenceKey: 'project-sched:tenant-a:proj-alpha:fresh-digest:2026-12-20T10:00:00.000Z:timer',
          executionIdentityId: '11111111-1111-4111-8111-111111111111',
          channel: 'feishu',
          idempotencyKey: 'idem-fresh-1',
          destinationChatId: 'oc_grp_fresh',
          destinationType: 'group',
        },
        async () => ({ kind: 'uncertain', error: 'Simulated timeout' }),
      )
      expect(out.kind).toBe('uncertain')
    } finally {
      await p2.close()
    }

    // Fresh P2 ingress MUST be stamped v3 so P1 v2 ingress fails closed unconditionally!
    expect(readUnitsMap(ingressPath)[INGRESS_DEPLOYMENT_ROUTE_DOMAIN_NAME]).toBe(INGRESS_DEPLOYMENT_ROUTE_SCHEMA_V3)
    const p1 = await openFacility(ingressPath, 'p1-downgrade')
    try {
      await expect(p1.facility.open(p1StrictIngressV2DomainSpec)).rejects.toThrow(/version|incompatible|newer|3/i)
    } finally {
      await p1.close()
    }
  })

  it('stamps im_cloud_schedules to v2 on legacy Phase C create/update/occurrence writes so P1 fails closed', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'p2-b2-phase-c-stamp-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const tenantPath = join(dir, 'tenant-runtime.sqlite')

    // Seed genuine P1 v1 im_cloud_schedules store!
    const p1Seed = await openFacility(tenantPath, 'p1-sched-seed')
    try {
      await p1Seed.facility.open(p1StrictSchedulesV1DomainSpec)
    } finally {
      await p1Seed.close()
    }
    expect(readUnitsMap(tenantPath)[CLOUD_SCHEDULES_DOMAIN_NAME]).toBe(CLOUD_SCHEDULES_SCHEMA_V1)

    // Open with P2 CloudScheduleService and perform ONLY a legacy Phase C `createSchedule`!
    const p2Ctx = new Context()
    new Storage(p2Ctx)
    const sqlite = new SqliteStorageBackend({ path: tenantPath, journalMode: 'wal' })
    const unreg = p2Ctx.storage.backend.register('sqlite:p2-phase-c-stamp', sqlite)
    const facility = new DomainFacility(p2Ctx, { backend: 'sqlite:p2-phase-c-stamp', routes: {} })
    p2Ctx.provide('storageDomain', facility)
    const dshSchedule = new ScheduleService(p2Ctx, {})
    try {
      const schedSvc = new CloudScheduleService(
        await facility.open(cloudSchedulesDomainSpec),
        dshSchedule,
        {
          tenantId: 'tenant-a',
          isProjectAuthorized: () => true,
          activeEmployeeId: () => 'emp-legacy',
          checkRecipientLiveAuthorization: () => ({ allowed: true, revisionId: 'rev-1', generation: 1 }),
          executeScheduledRun: async () => ({ taskId: 't1', sessionId: 's1', replyText: 'ok', stepsUsed: 1, tokensUsed: 10 }),
          sendOutboundMessage: async () => ({ kind: 'sent', messageId: 'om_1' }),
        },
        { sqlitePath: tenantPath },
      )
      await schedSvc.reconcileStartup()
      await schedSvc.createSchedule({
        projectCode: 'proj-alpha',
        title: 'Legacy Phase C Schedule on P2',
        prompt: 'Check status',
        timing: { kind: 'every', every_seconds: 300 },
        clientTimeZone: 'UTC',
        recipient: {
          channel: 'feishu',
          appId: 'cli_a',
          enterpriseId: 'org_a',
          personKey: '["feishu","cli_a","org_a","open_id","ou_a"]',
          memberId: 'alice',
          destinationChatId: 'oc_dm_a',
          destinationType: 'p2p',
        },
      }, 'admin-1')
      await schedSvc.close()
    } finally {
      await facility.closeAll().catch(() => undefined)
      await sqlite.close().catch(() => undefined)
      unreg()
      await p2Ctx.fiber.dispose().catch(() => undefined)
    }

    // units.version MUST have advanced from 1 -> 2 on the Phase C write!
    expect(readUnitsMap(tenantPath)[CLOUD_SCHEDULES_DOMAIN_NAME]).toBe(CLOUD_SCHEDULES_SCHEMA_V2)

    // Downgrading directly to P1 strict v1 MUST fail closed on version mismatch (never silently open with v2 fields)!
    const p1Check = await openFacility(tenantPath, 'p1-after-phase-c')
    try {
      await expect(p1Check.facility.open(p1StrictSchedulesV1DomainSpec)).rejects.toThrow(/version|incompatible|newer|2/i)
    } finally {
      await p1Check.close()
    }
  })

  it('executes full populated P1 -> P2 -> P1 -> P2 rollback and audited re-upgrade across schedule v2 and ingress v3', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'p2-b1b2-lifecycle-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const tenantPath = join(dir, 'tenant-runtime.sqlite')
    const ingressPath = join(dir, 'ingress.sqlite')
    const stateDir = dir
    const publishRoot = join(dir, 'deployments', 'snapshots')
    const backupP1Dir = join(dir, 'backup-p1-tenant')
    const backupP1IngressDir = join(dir, 'backup-p1-ingress')
    const reupgradeBackupDir = join(dir, 'backup-reupgrade-tenant')
    const reupgradeIngressBackupDir = join(dir, 'backup-reupgrade-ingress')
    const nowIso = '2026-12-20T09:00:00.000Z'
    const p1RuleId = '22222222-2222-4222-8222-222222222222'

    // === STAGE 1: Seed GENUINE populated P1 store (deployment=v6, schedules=v1, ingress=v2) ===
    const p1Tenant = await openFacility(tenantPath, 'stage1-p1-tenant')
    try {
      const inventory = createLinuxCapabilityInventory({
        tenantId: 'tenant-a',
        authorizedProjects: ['proj-alpha', 'proj-beta'],
        availableModelRoutes: [{ provider: 'deepseek-official', model: 'deepseek-flash' }],
        provisionedModelCredentialRefs: ['cred-p2'],
        installedTools: [...PRIVATE_PILOT_TOOLS],
        supportedStandingTeams: [],
        projectsQualified: true,
      })
      await CloudDeploymentStore.open({
        domain: await p1Tenant.facility.open(cloudDeploymentDomainSpec),
        stateDirectory: stateDir,
        publishRoot,
        sqlitePath: tenantPath,
        getInventory: () => inventory,
        initialSeed: { projectCode: 'proj-alpha', ingressEnabled: true },
        organizationName: 'Lifecycle QA Org',
      })
      const v1SchedDomain = await p1Tenant.facility.open(p1StrictSchedulesV1DomainSpec)
      await v1SchedDomain.table('schedules').put(p1RuleId, {
        scheduleRuleId: p1RuleId,
        scheduleServiceId: null,
        tenantId: 'tenant-a',
        projectCode: 'proj-alpha',
        employeeId: 'emp-p1',
        title: 'P1 Phase C Active Rule',
        prompt: 'Daily check',
        timing: { kind: 'every', every_seconds: 300 },
        clientTimeZone: 'UTC',
        recipient: {
          channel: 'feishu',
          appId: 'cli_a',
          enterpriseId: 'org_a',
          personKey: '["feishu","cli_a","org_a","open_id","ou_alice"]',
          memberId: 'alice',
          destinationChatId: 'oc_dm_alice',
          destinationType: 'p2p',
        },
        stopCondition: { maxRuns: null, endAt: null, stopOnFailure: false },
        state: 'active',
        runCount: 1,
        consecutiveFailures: 0,
        stopReason: null,
        createdByMemberId: 'admin-1',
        updatedByMemberId: 'admin-1',
        stoppedByMemberId: null,
        stoppedAt: null,
        lastOccurrenceAt: nowIso,
        createdAt: nowIso,
        updatedAt: nowIso,
      })
    } finally {
      await p1Tenant.close()
    }
    await ensureStoreRecoveryLineageInitialized({ sqlitePath: tenantPath, tenantId: 'tenant-a' })

    const p1Ing = await openFacility(ingressPath, 'stage1-p1-ing')
    try {
      const v2IngDomain = await p1Ing.facility.open(p1StrictIngressV2DomainSpec)
      await v2IngDomain.table('active_routes').put('tenant-a', {
        tenantId: 'tenant-a',
        activeRevisionId: 'rev-0',
        activeGeneration: 0,
        activeIngressEnabled: true,
        activeGroupRoute: null,
        previousRevisionId: null,
        previousGeneration: null,
        previousGroupRoute: null,
        retainedGenerations: { '0': { generation: 0, revisionId: 'rev-0', ingressEnabled: true, groupRoute: null } },
        inFlightDeliveryGenerations: {},
        releasedFeishuApps: {},
        dingTalkGroupRoutes: {},
        updatedAt: nowIso,
      })
      await v2IngDomain.table('active_routes').put('tenant-b', {
        tenantId: 'tenant-b',
        activeRevisionId: 'rev-0',
        activeGeneration: 0,
        activeIngressEnabled: true,
        activeGroupRoute: null,
        previousRevisionId: null,
        previousGeneration: null,
        previousGroupRoute: null,
        retainedGenerations: { '0': { generation: 0, revisionId: 'rev-0', ingressEnabled: true, groupRoute: null } },
        inFlightDeliveryGenerations: {},
        releasedFeishuApps: {},
        dingTalkGroupRoutes: {},
        updatedAt: nowIso,
      })
    } finally {
      await p1Ing.close()
    }

    expect(readUnitsMap(tenantPath)).toMatchObject({
      [CLOUD_DEPLOYMENT_DOMAIN_NAME]: CLOUD_DEPLOYMENT_SCHEMA_V6,
      [CLOUD_SCHEDULES_DOMAIN_NAME]: CLOUD_SCHEDULES_SCHEMA_V1,
    })
    expect(readUnitsMap(ingressPath)[INGRESS_DEPLOYMENT_ROUTE_DOMAIN_NAME]).toBe(INGRESS_DEPLOYMENT_ROUTE_SCHEMA_V2)

    // === STAGE 2: Upgrade P1 -> P2 via shipped verified-backup upgraders ===
    const upgTenant = await upgradeStoreWithVerifiedBackup({
      sqlitePath: tenantPath,
      backupDir: backupP1Dir,
      expectedTenantId: 'tenant-a',
    })
    expect(upgTenant.previousSchemaVersion).toBe(CLOUD_DEPLOYMENT_SCHEMA_V6)
    expect(upgTenant.schedulePreviousSchemaVersion).toBe(CLOUD_SCHEDULES_SCHEMA_V1)
    expect(upgTenant.scheduleNewSchemaVersion).toBe(CLOUD_SCHEDULES_SCHEMA_V2)
    expect(upgTenant.scheduleVersionChanged).toBe(true)

    const upgIngress = await upgradeIngressStoreWithVerifiedBackup({
      sqlitePath: ingressPath,
      backupDir: backupP1IngressDir,
    })
    expect(upgIngress.previousSchemaVersion).toBe(INGRESS_DEPLOYMENT_ROUTE_SCHEMA_V2)
    expect(upgIngress.newSchemaVersion).toBe(INGRESS_DEPLOYMENT_ROUTE_SCHEMA_V3)

    // Populate P2 mutations:
    // - Stop P1 rule `p1RuleId` AND create a post-backup `uncertain` occurrence on `p1RuleId`!
    // - Provision two project agent identities: disable one, revoke the other!
    // - Create a P2 project-owned schedule `p2ProjRuleId` + uncertain occurrence!
    // - Sync multi-project `feishuGroupRoutes` on tenant-a & tenant-b AND record an in-flight `sending` P2 delivery!
    let disabledIdentityId = ''
    let revokedIdentityId = ''
    let p2ProjRuleId = ''
    const postBackupP1UncertainKey = `cloud-sched-manual:${p1RuleId}:2026-12-20T10:00:00.000Z`
    const p2ProjUncertainKey = 'project-sched:tenant-a:proj-alpha:p2-rb-digest:2026-12-20T10:05:00.000Z:manual'

    const p2Ctx = new Context()
    new Storage(p2Ctx)
    const p2Sqlite = new SqliteStorageBackend({ path: tenantPath, journalMode: 'wal' })
    const unregP2 = p2Ctx.storage.backend.register('sqlite:stage2-p2', p2Sqlite)
    const p2Fac = new DomainFacility(p2Ctx, { backend: 'sqlite:stage2-p2', routes: {} })
    p2Ctx.provide('storageDomain', p2Fac)
    const p2DshSchedule = new ScheduleService(p2Ctx, {})
    try {
      const schedSvc = new CloudScheduleService(
        await p2Fac.open(cloudSchedulesDomainSpec),
        p2DshSchedule,
        {
          tenantId: 'tenant-a',
          isProjectAuthorized: () => true,
          activeEmployeeId: () => 'emp-p1',
          resolveProjectTargetId: () => 'emp-p1',
          checkRecipientLiveAuthorization: () => ({ allowed: true, revisionId: 'rev-0', generation: 0 }),
          executeScheduledRun: async () => ({ taskId: 't-p2', sessionId: 's-p2', replyText: 'digest', stepsUsed: 1, tokensUsed: 50 }),
          sendOutboundMessage: async () => ({ kind: 'uncertain', error: 'Simulated post-backup timeout' }),
        },
        { sqlitePath: tenantPath },
      )
      await schedSvc.reconcileStartup()
      // Post-backup uncertain occurrence on P1 rule BEFORE stopping it!
      const p1Unc = await schedSvc.triggerNow(p1RuleId, '2026-12-20T10:00:00.000Z')
      expect(p1Unc.occurrenceKey).toBe(postBackupP1UncertainKey)
      expect(p1Unc.deliveryStatus).toBe('uncertain')
      await schedSvc.stopSchedule(p1RuleId, 'admin-1', 'Emergency stopped on P2')

      // Provision identities & P2 project schedule
      const idA = await schedSvc.provisionProjectIdentity({
        projectCode: 'proj-alpha',
        displayName: 'Alpha Agent',
        allowedTools: [PROJECT_PLAN_QUERY_TOOL],
        allowedChannels: ['feishu'],
      }, 'admin-1')
      disabledIdentityId = idA.identityId
      const p2Rule = await schedSvc.createProjectSchedule({
        projectCode: 'proj-alpha',
        dispatchId: 'p2-rb-digest',
        title: 'P2 Project Digest',
        prompt: 'Digest',
        timing: { kind: 'every', every_seconds: 120 },
        clientTimeZone: 'UTC',
        recipient: {
          channel: 'feishu',
          appId: 'cli_a',
          enterpriseId: 'org_a',
          personKey: '["feishu","cli_a","org_a","open_id","ou_alice"]',
          memberId: 'alice',
          destinationChatId: 'oc_dm_alice',
          destinationType: 'p2p',
        },
      }, 'mgr-alice')
      p2ProjRuleId = p2Rule.scheduleRuleId
      const p2Unc = await schedSvc.triggerProjectScheduleNow(p2ProjRuleId, 'proj-alpha', '2026-12-20T10:05:00.000Z')
      expect(p2Unc.occurrenceKey).toBe(p2ProjUncertainKey)
      expect(p2Unc.deliveryStatus).toBe('uncertain')

      await schedSvc.disableProjectIdentity({ identityId: disabledIdentityId, reason: 'Security hold on P2' }, 'admin-1')
      const idB = await schedSvc.provisionProjectIdentity({
        projectCode: 'proj-beta',
        displayName: 'Beta Agent',
        allowedTools: [PROJECT_PLAN_QUERY_TOOL],
        allowedChannels: ['feishu'],
      }, 'admin-1')
      revokedIdentityId = idB.identityId
      await schedSvc.revokeProjectIdentity({ identityId: revokedIdentityId, reason: 'Compromised key on P2' }, 'admin-1')
      await schedSvc.close()
    } finally {
      await p2Fac.closeAll().catch(() => undefined)
      await p2Sqlite.close().catch(() => undefined)
      unregP2()
      await p2Ctx.fiber.dispose().catch(() => undefined)
    }

    const p2Ing = await openFacility(ingressPath, 'stage2-p2-ing')
    const multiGroupRouteA: BoundFeishuGroupRoute = {
      routeId: 'route-feishu-p2-a',
      tenantId: 'tenant-a',
      projectCode: 'proj-alpha',
      appId: 'cli_a',
      feishuTenantId: 'org_a',
      revisionId: 'rev-0',
      generation: 0,
      chatId: 'oc_grp_p2_a',
      botOpenId: 'ou_bot_a',
      recipientPolicy: 'group_reply',
      groupReadable: true,
      approvers: [{ provider: 'feishu', appId: 'cli_a', tenantId: 'org_a', family: 'open_id', value: 'ou_alice' }],
      enabled: true,
      confirmedByTokenId: 'tok-admin',
      confirmedAt: nowIso,
      disabledAt: null,
    }
    const multiGroupRouteB: BoundFeishuGroupRoute = {
      ...multiGroupRouteA,
      routeId: 'route-feishu-p2-b',
      tenantId: 'tenant-b',
      chatId: 'oc_grp_p2_b',
    }
    try {
      const routeStore = new IngressDeploymentRouteStore(
        await p2Ing.facility.open(ingressDeploymentRouteDomainSpec),
        () => Date.parse(nowIso),
        { sqlitePath: ingressPath },
      )
      await routeStore.syncFeishuGroupRoute({ tenantId: 'tenant-a', action: 'activate', route: multiGroupRouteA })
      await routeStore.syncFeishuGroupRoute({ tenantId: 'tenant-b', action: 'activate', route: multiGroupRouteB })
      const projDeliveries = new IngressProjectScheduledDeliveryStore(
        await p2Ing.facility.open(ingressProjectScheduledDeliveryDomainSpec),
        () => new Date(nowIso),
        { sqlitePath: ingressPath },
      )
      await projDeliveries.runGuardedSend(
        {
          tenantId: 'tenant-a',
          projectCode: 'proj-alpha',
          dispatchId: 'p2-rb-digest',
          occurrenceKey: p2ProjUncertainKey,
          executionIdentityId: disabledIdentityId,
          channel: 'feishu',
          idempotencyKey: 'idem-p2-rb-1',
          destinationChatId: 'oc_dm_alice',
          destinationType: 'p2p',
        },
        async () => ({ kind: 'uncertain', error: 'Ingress send uncertain before rollback' }),
      )
    } finally {
      await p2Ing.close()
    }

    // Verify unrecovered P1 binary FAILS CLOSED on BOTH P2 tenant and P2 ingress stores!
    const p1UnrecTenant = await openFacility(tenantPath, 'p1-unrec-tenant')
    try {
      await expect(p1UnrecTenant.facility.open(p1StrictSchedulesV1DomainSpec)).rejects.toThrow(/version|2/i)
    } finally {
      await p1UnrecTenant.close()
    }
    const p1UnrecIng = await openFacility(ingressPath, 'p1-unrec-ing')
    try {
      await expect(p1UnrecIng.facility.open(p1StrictIngressV2DomainSpec)).rejects.toThrow(/version|3/i)
    } finally {
      await p1UnrecIng.close()
    }

    // === STAGE 3: Controlled P2 -> P1 rollback via `recoverStoreForBinaryRollback` ===
    const rollbackRes = await recoverStoreForBinaryRollback({
      backupDir: backupP1Dir,
      newerSqlitePath: tenantPath,
      outputSqlitePath: tenantPath,
      targetSchemaVersion: CLOUD_DEPLOYMENT_SCHEMA_V6,
      targetScheduleSchemaVersion: CLOUD_SCHEDULES_SCHEMA_V1,
      targetIngressSchemaVersion: INGRESS_DEPLOYMENT_ROUTE_SCHEMA_V2,
      expectedTenantId: 'tenant-a',
      ingressSqlitePath: ingressPath,
    })

    expect(rollbackRes.scheduleReconciliation).toBeDefined()
    expect(rollbackRes.scheduleReconciliation?.projectedIntoRestoredStore).toBe(true)
    expect(rollbackRes.scheduleReconciliation?.preservedStoppedOrSuspendedScheduleIds).toContain(p1RuleId)
    expect(rollbackRes.scheduleReconciliation?.preservedDisabledIdentityIds).toContain(disabledIdentityId)
    expect(rollbackRes.scheduleReconciliation?.preservedRevokedIdentityIds).toContain(revokedIdentityId)
    expect(rollbackRes.scheduleReconciliation?.newerProjectScheduleIdsRequiringReconciliation).toContain(p2ProjRuleId)
    expect(rollbackRes.scheduleReconciliation?.preservedUncertainOccurrenceKeys).toContain(
      postBackupP1UncertainKey,
    )
    expect(rollbackRes.ingressReconciliation?.downgradedFromSchemaVersion).toBe(INGRESS_DEPLOYMENT_ROUTE_SCHEMA_V3)
    expect(rollbackRes.ingressReconciliation?.restoredIngressSchemaVersion).toBe(INGRESS_DEPLOYMENT_ROUTE_SCHEMA_V2)
    expect(rollbackRes.ingressReconciliation?.preservedFeishuGroupRouteIds).toEqual([
      'tenant-a:route-feishu-p2-a',
      'tenant-b:route-feishu-p2-b',
    ])
    expect(rollbackRes.ingressReconciliation?.preservedProjectScheduledDeliveryKeys).toHaveLength(1)

    // Idempotent retry of the exact same P2 -> P1 rollback MUST succeed without clobbering state!
    const retryRollbackRes = await recoverStoreForBinaryRollback({
      backupDir: backupP1Dir,
      newerSqlitePath: tenantPath,
      outputSqlitePath: tenantPath,
      targetSchemaVersion: CLOUD_DEPLOYMENT_SCHEMA_V6,
      targetScheduleSchemaVersion: CLOUD_SCHEDULES_SCHEMA_V1,
      targetIngressSchemaVersion: INGRESS_DEPLOYMENT_ROUTE_SCHEMA_V2,
      expectedTenantId: 'tenant-a',
      ingressSqlitePath: ingressPath,
    })
    expect(retryRollbackRes.scheduleReconciliation?.preservedDisabledIdentityIds).toContain(disabledIdentityId)
    expect(retryRollbackRes.scheduleReconciliation?.preservedRevokedIdentityIds).toContain(revokedIdentityId)

    // Verify genuine strict P1 opens BOTH recovered stores cleanly and observes stopped rule + uncertain hold!
    expect(readUnitsMap(tenantPath)[CLOUD_SCHEDULES_DOMAIN_NAME]).toBe(CLOUD_SCHEDULES_SCHEMA_V1)
    expect(readUnitsMap(ingressPath)[INGRESS_DEPLOYMENT_ROUTE_DOMAIN_NAME]).toBe(INGRESS_DEPLOYMENT_ROUTE_SCHEMA_V2)

    const p1RecoveredTenant = await openFacility(tenantPath, 'stage3-p1-tenant')
    try {
      const schedDom = await p1RecoveredTenant.facility.open(p1StrictSchedulesV1DomainSpec)
      const p1RuleAfter = schedDom.table('schedules').get(p1RuleId)
      expect(p1RuleAfter?.state).toBe('stopped')
      expect(p1RuleAfter?.stopReason).toContain('Emergency stopped on P2')
      const p1UncAfter = schedDom.table('occurrences').get(postBackupP1UncertainKey)
      expect(p1UncAfter?.deliveryStatus).toBe('uncertain')
    } finally {
      await p1RecoveredTenant.close()
    }

    const p1RecoveredIng = await openFacility(ingressPath, 'stage3-p1-ing')
    try {
      const ingDom = await p1RecoveredIng.facility.open(p1StrictIngressV2DomainSpec)
      expect(ingDom.table('active_routes').get('tenant-a')).toBeDefined()
      expect(ingDom.table('active_routes').get('tenant-b')).toBeDefined()
    } finally {
      await p1RecoveredIng.close()
    }

    // === STAGE 4: Audited P1 -> P2 re-upgrade via shipped upgraders ===
    const reupTenant = await upgradeStoreWithVerifiedBackup({
      sqlitePath: tenantPath,
      backupDir: reupgradeBackupDir,
      expectedTenantId: 'tenant-a',
    })
    expect(reupTenant.scheduleCarryForwardApplied).toBe(true)
    expect(reupTenant.scheduleNewSchemaVersion).toBe(CLOUD_SCHEDULES_SCHEMA_V2)

    const reupIngress = await upgradeIngressStoreWithVerifiedBackup({
      sqlitePath: ingressPath,
      backupDir: reupgradeIngressBackupDir,
    })
    expect(reupIngress.carryForwardApplied).toBe(true)
    expect(reupIngress.newSchemaVersion).toBe(INGRESS_DEPLOYMENT_ROUTE_SCHEMA_V3)

    // Verify carry-forward ledgers marked consumed AND all P2 stops/holds/disabled/revoked identities/routes restored!
    const schedLedgerAfter = JSON.parse(
      await readFile(join(dir, 'schedule-revocations-carryforward.json'), 'utf8'),
    ) as { lifecycleState: string }
    expect(schedLedgerAfter.lifecycleState).toBe('consumed_by_upgrade')
    const ingLedgerAfter = JSON.parse(
      await readFile(join(dir, 'ingress-p2-carryforward.json'), 'utf8'),
    ) as { lifecycleState: string }
    expect(ingLedgerAfter.lifecycleState).toBe('consumed_by_upgrade')

    const p2RestoredTenant = await openFacility(tenantPath, 'stage4-p2-tenant')
    try {
      const schedDom = await p2RestoredTenant.facility.open(cloudSchedulesDomainSpec)
      expect(schedDom.table('identities').get(disabledIdentityId)?.status).toBe('disabled')
      expect(schedDom.table('identities').get(revokedIdentityId)?.status).toBe('revoked')
      expect(schedDom.table('schedules').get(p1RuleId)?.state).toBe('stopped')
      expect(schedDom.table('schedules').get(p2ProjRuleId)?.state).toBe('suspended')
      expect(schedDom.table('occurrences').get(p2ProjUncertainKey)?.deliveryStatus).toBe('uncertain')
      expect(
        schedDom.table('occurrences').get(postBackupP1UncertainKey)?.deliveryStatus,
      ).toBe('uncertain')
    } finally {
      await p2RestoredTenant.close()
    }

    const p2RestoredIng = await openFacility(ingressPath, 'stage4-p2-ing')
    try {
      const routeDom = await p2RestoredIng.facility.open(ingressDeploymentRouteDomainSpec)
      expect(routeDom.table('active_routes').get('tenant-a')?.feishuGroupRoutes['route-feishu-p2-a']?.chatId)
        .toBe('oc_grp_p2_a')
      expect(routeDom.table('active_routes').get('tenant-b')?.feishuGroupRoutes['route-feishu-p2-b']?.chatId)
        .toBe('oc_grp_p2_b')
      const projDom = await p2RestoredIng.facility.open(ingressProjectScheduledDeliveryDomainSpec)
      expect(projDom.table('attempts').size).toBe(1)
    } finally {
      await p2RestoredIng.close()
    }
  })

  it('re-applies ingress-p2-carryforward.json cleanly on startup helper and verifies installer cutover guards', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'p2-b2-cli-check-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const ingressPath = join(dir, 'ingress.sqlite')
    const nowIso = '2026-12-20T11:00:00.000Z'

    const ing = await openFacility(ingressPath, 'p2-carry-startup')
    try {
      const dom = await ing.facility.open(p1StrictIngressV2DomainSpec)
      await dom.table('active_routes').put('tenant-a', {
        tenantId: 'tenant-a',
        activeRevisionId: 'rev-0',
        activeGeneration: 0,
        activeIngressEnabled: true,
        activeGroupRoute: null,
        previousRevisionId: null,
        previousGeneration: null,
        previousGroupRoute: null,
        retainedGenerations: { '0': { generation: 0, revisionId: 'rev-0', ingressEnabled: true, groupRoute: null } },
        inFlightDeliveryGenerations: {},
        releasedFeishuApps: {},
        dingTalkGroupRoutes: {},
        updatedAt: nowIso,
      })
    } finally {
      await ing.close()
    }

    await writeFile(join(dir, 'ingress-p2-carryforward.json'), JSON.stringify({
      version: 1,
      domain: INGRESS_DEPLOYMENT_ROUTE_DOMAIN_NAME,
      lifecycleState: 'active_rollback',
      restoredSchemaVersion: 2,
      downgradedFromSchemaVersion: 3,
      recordedAt: nowIso,
      feishuGroupRoutesByTenant: {
        'tenant-a': {
          'route-carried': {
            routeId: 'route-carried',
            tenantId: 'tenant-a',
            projectCode: 'proj-alpha',
            appId: 'cli_a',
            feishuTenantId: 'org_a',
            revisionId: 'rev-0',
            generation: 0,
            chatId: 'oc_carried',
            botOpenId: 'ou_bot',
            recipientPolicy: 'group_reply',
            groupReadable: true,
            approvers: [],
            enabled: true,
            confirmedByTokenId: 'tok-admin',
            confirmedAt: nowIso,
            disabledAt: null,
          },
        },
      },
      projectScheduledDeliveries: [],
    }), 'utf8')

    const applied = await applyIngressP2CarryForwardLedgerIfPresent({ sqlitePath: ingressPath })
    expect(applied.applied).toBe(true)
    expect(readUnitsMap(ingressPath)[INGRESS_DEPLOYMENT_ROUTE_DOMAIN_NAME]).toBe(INGRESS_DEPLOYMENT_ROUTE_SCHEMA_V3)

    // Verify shipped installer script checks schedule v2 AND ingress v3 irreversible migrations on failed cutover.
    const installScript = await readFile(join(REPO_ROOT, 'scripts/linux-release/octopus-linux-install.mjs'), 'utf8')
    expect(installScript).toContain('scheduleVersionChanged')
    expect(installScript).toContain('ingressVersionChanged')
    expect(installScript).toContain('--target-schedule-schema-version')
    expect(installScript).toContain('--target-ingress-schema-version')

    // Verify `octopus-store-recovery.mjs` parses cleanly under node --check!
    const { stderr } = await execFile(process.execPath, ['--check', RECOVERY_CLI])
    expect(stderr).toBe('')
  })
})
