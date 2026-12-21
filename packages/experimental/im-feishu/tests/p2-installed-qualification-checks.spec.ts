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
      im_cloud_schedules: 2,
      im_cloud_project_workspace: 1,
      im_cloud_dingtalk: 1,
      im_ingress_project_scheduled_deliveries: 1,
    },
    checks: {
      separateProjectDeliveryIngressVerified: true,
      deviceCredentialAndRevocationVerified: true,
      hostAdminNotManagerRejected: true,
      ordinaryMemberScheduleMutationRejected: true,
      projectIdentityLifecycleVerified: true,
      narrowedAclToolIntersectionVerified: true,
      creatorRemovalPreservedScheduleVerified: true,
      identityDisablementBlockedRunsAcrossRestart: true,
      uncertainSendHeldAcrossRestartVerified: true,
      concurrentRevocationAcrossRestartVerified: true,
      dingTalkDmBeforeGroupEnforced: true,
      feishuAndDingTalkCoentrySharedViewsVerified: true,
      cliReadAndMutationGuardVerified: true,
    },
    observed: {
      planRevisionAfterCoentry: 3,
      activityChannelsObserved: ['feishu', 'dingtalk', 'project_schedule'],
      uncertainOccurrenceKey: 'proj-sched:tenant-a:proj-p2:daily:2026-12-20T09:00:00.000Z:auto',
      feishuOutboundCount: 2,
      dingTalkOutboundCount: 1,
    },
  }
}

describe('P2 installed Linux systemd qualification checks', () => {
  it('accepts a complete P2 installed report with explicit pending real-world recipient receipt', () => {
    const valid = makeValidReport()
    const parsed = assertP2InstalledQualificationReport(valid)
    expect(parsed.desktopClientsClosed).toBe(true)
    expect(parsed.realWorldRecipientReceipt).toBe('pending')
    expect(parsed.schemaVersions.im_cloud_schedules).toBeGreaterThanOrEqual(2)
    expect(parsed.schemaVersions.im_ingress_project_scheduled_deliveries).toBeGreaterThanOrEqual(1)
  })

  it('fails closed when realWorldRecipientReceipt is fabricated, Desktop clients are not closed, schema is v1, or either IM channel is absent', () => {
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
      observed: { ...base.observed, activityChannelsObserved: ['feishu'] },
    })).toThrow()
    expect(() => assertP2InstalledQualificationReport({
      ...base,
      checks: { ...base.checks, uncertainSendHeldAcrossRestartVerified: false },
    })).toThrow()
  })

  it('exposes the exact reproducible installed qualification command and keeps the harness free of live external endpoints', async () => {
    const cmd = buildP2InstalledQualificationCommand({
      tarballPath: 'dist/linux-release/octopus-linux-arm64-0.2.1-alpha.1.tar.gz',
    })
    expect(cmd).toContain('qualify-p2-project-workspace-installed.ts')
    expect(cmd).toContain('octopus-linux-arm64-0.2.1-alpha.1.tar.gz')

    const source = await readFile(P2_INSTALLED_SCRIPT_PATH, 'utf8')
    expect(source).not.toContain('open.feishu.cn')
    expect(source).not.toContain('api.dingtalk.com')
    expect(source).toContain('realWorldRecipientReceipt: \'pending\'')
    expect(source).toContain('dsh-im-a-resident.service')
    expect(source).toContain('dsh-im-ingress.service')
    expect(source).toContain('HOST_ADMIN_NOT_MANAGER')
    expect(source).toContain('NOT_DESIGNATED_MANAGER')
    expect(source).toContain('DM_VERIFICATION_REQUIRED')
    expect(source).toContain('p2-force-uncertain.flag')
    expect(source).toContain('systemctl')
    expect(source).toContain('octopus-cloud-cli')
  })
})
