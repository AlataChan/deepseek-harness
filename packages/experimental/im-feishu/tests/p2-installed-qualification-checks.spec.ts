/**
 * Contract and negative-control checks for the P2 installed Linux systemd qualification harness
 * (`tests/linux/qualify-p2-project-workspace-installed.ts`).
 */

import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  assertP2InstalledQualificationReport,
  buildP2InstalledQualificationCommand,
  type P2InstalledQualificationReport,
} from './linux/qualify-p2-project-workspace-installed.ts'

const TESTS_DIR = dirname(fileURLToPath(import.meta.url))
const P2_INSTALLED_SCRIPT_PATH = join(TESTS_DIR, 'linux/qualify-p2-project-workspace-installed.ts')

function makeValidReport(): P2InstalledQualificationReport {
  return {
    ok: true,
    suite: 'qualify-p2-project-workspace-installed',
    desktopClientsClosed: true,
    realWorldRecipientReceipt: 'pending',
    schemaVersions: {
      im_cloud_deployment: 6,
      im_cloud_schedules: 2,
      im_cloud_project_workspace: 1,
      im_cloud_dingtalk: 1,
      im_ingress_deployment_routes: 3,
      im_ingress_scheduled_deliveries: 1,
      im_ingress_project_scheduled_deliveries: 1,
    },
    checks: {
      crossUidSecretDenied: true,
      separateProjectDeliveryIngressVerified: true,
      deviceCredentialAndRevocationVerified: true,
      hostAdminNotManagerRejected: true,
      ordinaryMemberScheduleMutationRejected: true,
      projectIdentityLifecycleVerified: true,
      narrowedAclToolIntersectionVerified: true,
      autonomousTimerFiredWithoutManualTrigger: true,
      autonomousTimerZeroDuplicatesAcrossRestart: true,
      managerScheduleEditVerified: true,
      creatorRemovalPreservedScheduleVerified: true,
      removedCreatorDingTalkNullMemberIdBlocked: true,
      identityDisablementBlockedRunsAcrossRestart: true,
      uncertainSendHeldAcrossRestartVerified: true,
      concurrentRevocationAcrossRestartVerified: true,
      dingTalkDmBeforeGroupEnforced: true,
      feishuAndDingTalkCoentrySharedViewsVerified: true,
      sharedKbAndAssetV2CoentryVerified: true,
      freshDataPersistedAcrossRestartVerified: true,
      cliReadAndMutationGuardVerified: true,
    },
    observed: {
      planRevisionAfterCoentry: 2,
      assetVersionsAfterCoentry: 2,
      kbSearchMatchedV2: true,
      activityChannelsObserved: ['feishu', 'dingtalk', 'project_schedule'],
      autonomousTimerOccurrenceKey: 'project-sched:tenant-a:proj-inst-p2:p2-inst-auto-timer:2026-12-20T09:00:00.000Z:timer',
      autonomousTimerElapsedMs: 61_500,
      autonomousTimerDeliveriesAfterSecondRestart: 1,
      projectDeliveryStoreRowCount: 1,
      legacyDeliveryStoreRowCount: 0,
      uncertainOccurrenceKey: 'project-sched:tenant-a:proj-inst-p2:p2-inst-uncertain:2026-12-20T18:00:00.000Z:manual',
      feishuOutboundCount: 6,
      dingTalkOutboundCount: 5,
    },
  }
}

describe('P2 installed Linux systemd qualification checks', () => {
  it('accepts a complete P2 installed report with real autonomous timer and explicit pending real-world recipient receipt', () => {
    const valid = makeValidReport()
    const parsed = assertP2InstalledQualificationReport(valid)
    expect(parsed.desktopClientsClosed).toBe(true)
    expect(parsed.realWorldRecipientReceipt).toBe('pending')
    expect(parsed.schemaVersions.im_cloud_schedules).toBeGreaterThanOrEqual(2)
    expect(parsed.schemaVersions.im_ingress_deployment_routes).toBeGreaterThanOrEqual(3)
    expect(parsed.schemaVersions.im_ingress_project_scheduled_deliveries).toBeGreaterThanOrEqual(1)
    expect(parsed.observed.autonomousTimerOccurrenceKey.endsWith(':timer')).toBe(true)
  })

  it('fails closed when receipt is fabricated, timer key is manual, schema versions regress, or channels are missing', () => {
    const base = makeValidReport()
    expect(() => assertP2InstalledQualificationReport({
      ...base,
      realWorldRecipientReceipt: 'confirmed',
    })).toThrow()
    expect(() => assertP2InstalledQualificationReport({
      ...base,
      desktopClientsClosed: false,
    })).toThrow()
    expect(() => assertP2InstalledQualificationReport({
      ...base,
      schemaVersions: { ...base.schemaVersions, im_cloud_schedules: 1 },
    })).toThrow()
    expect(() => assertP2InstalledQualificationReport({
      ...base,
      schemaVersions: { ...base.schemaVersions, im_ingress_deployment_routes: 2 },
    })).toThrow()
    expect(() => assertP2InstalledQualificationReport({
      ...base,
      observed: {
        ...base.observed,
        autonomousTimerOccurrenceKey: 'project-sched:tenant-a:proj-inst-p2:auto:2026-12-20T09:00:00.000Z:manual',
      },
    })).toThrow()
    expect(() => assertP2InstalledQualificationReport({
      ...base,
      observed: { ...base.observed, activityChannelsObserved: ['feishu', 'dingtalk'] },
    })).toThrow()
    expect(() => assertP2InstalledQualificationReport({
      ...base,
      checks: { ...base.checks, uncertainSendHeldAcrossRestartVerified: false },
    })).toThrow()
  })

  it('exposes the exact reproducible installed qualification command and enforces isolated real-daemon execution invariants', async () => {
    const cmd = buildP2InstalledQualificationCommand({
      tarballPath: 'dist/linux-release/octopus-linux-arm64-0.2.1-alpha.1.tar.gz',
    })
    expect(cmd).toContain('qualify-p2-project-workspace-installed.ts')
    expect(cmd).toContain('octopus-linux-arm64-0.2.1-alpha.1.tar.gz')

    const source = await readFile(P2_INSTALLED_SCRIPT_PATH, 'utf8')
    expect(source).not.toContain('open.feishu.cn')
    expect(source).not.toContain('https://api.dingtalk.com')
    expect(source).toContain('imIngressExternalFixture')
    expect(source).not.toContain('/bin/octopus-cloud-cli')
    expect(source).not.toContain('--skip-signature-check')
    expect(source).not.toContain('bootstrap-admin-token')
    expect(source).toContain('\'--network\', \'none\'')
    expect(source).toContain('scripts/octopus-linux-install.mjs')
    expect(source).toContain('realWorldRecipientReceipt: \'pending\'')
    expect(source).toContain('dsh-im-a-resident.service')
    expect(source).toContain('dsh-im-ingress.service')
    expect(source).toContain('HOST_ADMIN_NOT_MANAGER')
    expect(source).toContain('NOT_DESIGNATED_MANAGER')
    expect(source).toContain('DM_VERIFICATION_REQUIRED')
    expect(source).toContain('p2-force-uncertain.flag')
    expect(source).toContain('systemctl')
    expect(source).toContain('octopus-cloud-cli')
    expect(source).toContain('u_im_ingress_project_scheduled_deliveries_deliveries')
  })
})
