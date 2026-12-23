import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import { AssistantService } from '../src/index.ts'

describe('AI Employee P2 Organization Template Sanitization & Cross-Member Handoffs', () => {
  let tmpDir: string
  let storageDir: string
  let lockPath: string
  let disposers: Array<() => Promise<void> | void>

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'dsh-p2-org-'))
    storageDir = join(tmpDir, 'storages')
    lockPath = join(storageDir, 'assistants.lock')
    disposers = []
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    for (const dispose of disposers.reverse()) {
      await dispose()
    }
    rmSync(tmpDir, { recursive: true, force: true })
  })

  async function createService(desktopImMock?: Record<string, unknown>) {
    const ctx = new Context()
    await ctx.plugin(Storage)
    await ctx.plugin(StorageJson, { root: storageDir })
    await ctx.plugin(StorageDomain, { backend: 'json' })
    if (desktopImMock) {
      ctx.provide('desktopIm', desktopImMock as never)
    }
    const service = new AssistantService(ctx, { lockPath, autoOpen: true })
    await service.initCatalog({ lockPath })
    disposers.push(async () => {
      await service.dispose()
      await ctx.fiber.dispose()
    })
    return { ctx, service }
  }

  it('exports sanitized employee templates without private memory, credentials, or local folder paths', async () => {
    const { service } = await createService()
    const clean = await service.createProfile({
      name: '林溪',
      responsibility: '整理项目记录与周报',
      instructions: '列出事实依据和待确认问题。',
      avatar: 'character:portrait-glasses',
      capabilities: {
        allowedPaths: ['/Users/alice/private-ngo-budget'],
        allowedTools: ['read_file'],
      },
    })
    await service.saveMemory({ kind: 'profile', profileId: clean.id }, 'Private local donor notes never to be shared')

    const exported = await service.exportEmployeeTemplate(clean.id)
    expect(exported).toEqual({
      name: '林溪',
      responsibility: '整理项目记录与周报',
      instructions: '列出事实依据和待确认问题。',
      avatar: 'character:portrait-glasses',
    })
    expect('capabilities' in exported).toBe(false)
    expect('memories' in exported).toBe(false)
    expect(JSON.stringify(exported)).not.toContain('private-ngo-budget')
    expect(JSON.stringify(exported)).not.toContain('donor notes')

    // Reject templates carrying secret tokens or local filesystem paths in instructions.
    const leakySecret = await service.createProfile({
      name: 'Leaky Secret',
      responsibility: 'Test',
      instructions: 'Use api_key=sk-1234567890abcdefghijklmnop for auth',
    })
    await expect(service.exportEmployeeTemplate(leakySecret.id)).rejects.toThrow(/secret-like credentials/u)

    const leakyPath = await service.createProfile({
      name: 'Leaky Path',
      responsibility: 'Test',
      instructions: 'Read /Users/alice/secret/budget.xlsx directly',
    })
    await expect(service.exportEmployeeTemplate(leakyPath.id)).rejects.toThrow(/local filesystem path/u)
  })

  it('keeps local standing-team delegation separate from cross-member org handoffs and blocks leaked inputs', async () => {
    const { service } = await createService({
      getCloudOrgConnectionStatus: async () => ({ connected: true, tenantId: 'org-qinghe' }),
      getCloudCapabilityStatus: async () => ({ disabledEmployeeIds: [], revokedEmployeeIds: [] }),
    })
    const emp = await service.createProfile({ name: '林溪', responsibility: '跨成员审校' })

    // Same-member local destination is blocked so local standing teams stay in GroupRoundScheduler.
    await expect(service.createEmployeeOrgHandoff({
      organizationId: 'org-qinghe',
      requester: { memberId: 'member-alice' },
      assignee: { memberId: 'member-alice', employeeId: emp.id },
      task: 'Local team review',
      resultDestination: { kind: 'requester_inbox', destinationId: 'inbox:alice' },
    })).rejects.toThrow(/local_standing_team_delegation_separate/u)

    await expect(service.createEmployeeOrgHandoff({
      organizationId: 'org-qinghe',
      requester: { memberId: 'member-alice' },
      assignee: { memberId: 'member-bob', employeeId: emp.id },
      task: 'Team round destination',
      resultDestination: { kind: 'project_publication', destinationId: 'team:local-doc-squad' },
    })).rejects.toThrow(/local_standing_team_delegation_separate/u)

    // Private local paths and secret tokens in permittedInputs are blocked.
    await expect(service.createEmployeeOrgHandoff({
      organizationId: 'org-qinghe',
      requester: { memberId: 'member-alice' },
      assignee: { memberId: 'member-bob', employeeId: emp.id },
      task: 'Summarize Q4 brief',
      permittedInputs: [{ label: 'brief.md', excerpt: 'Load /Users/alice/Desktop/private.csv' }],
      resultDestination: { kind: 'project_publication', destinationId: 'project:proj-alpha' },
    })).rejects.toThrow(/private local folder path/u)
  })

  it('enforces explicit share choice, two-phase revocation recheck, cross-org isolation, and at-most-once delivery on retry', async () => {
    let revokedEmployeeIds: string[] = []
    let activeTenantId = 'org-qinghe'
    const requestCloudProjectPublication = vi.fn(async (input: { clientRequestId: string }) => ({
      record: { publicationId: `pub-for-${input.clientRequestId}` },
    }))

    const { service } = await createService({
      getCloudOrgConnectionStatus: async () => ({ connected: true, tenantId: activeTenantId }),
      getCloudCapabilityStatus: async () => ({ disabledEmployeeIds: [], revokedEmployeeIds }),
      requestCloudProjectPublication,
    })

    const emp = await service.createProfile({ name: '林溪', responsibility: '机构交接执行' })

    // 1. Cross-organization isolation blocks foreign org handoff creation.
    await expect(service.createEmployeeOrgHandoff({
      organizationId: 'org-foreign',
      requester: { memberId: 'member-ext' },
      assignee: { memberId: 'member-bob', employeeId: emp.id },
      task: 'Cross-org probe',
      resultDestination: { kind: 'project_publication', destinationId: 'project:proj-foreign' },
    })).rejects.toThrow(/cross_organization_denied/u)

    // 2. Valid cross-member handoff records requester, assignee, task, permitted inputs, destination, and handoff:* key.
    const handoff = await service.createEmployeeOrgHandoff({
      handoffId: 'hnd-q4-brief',
      organizationId: 'org-qinghe',
      requester: { memberId: 'member-alice' },
      assignee: { memberId: 'member-bob', employeeId: emp.id },
      task: '核对第四季度项目成果摘要',
      permittedInputs: [{ label: 'materials/q4-summary.md', sha256: 'a'.repeat(64) }],
      resultDestination: {
        kind: 'project_publication',
        destinationId: 'project:proj-beta',
        projectCode: 'proj-beta',
      },
    })
    expect(handoff.deliveryKey).toBe('handoff:hnd-q4-brief')
    expect(handoff.state).toBe('handed_off')
    expect(handoff.shareChoice).toBe('pending_choice')

    // 3. Completing task does NOT auto-share; it waits for explicit choice, and cross-org callers cannot touch it.
    await expect(
      service.recordEmployeeOrgHandoffResult(handoff.handoffId, 'Cross-org tampered summary', 'org-foreign'),
    ).rejects.toThrow(/cross_organization_denied/u)

    const completed = await service.recordEmployeeOrgHandoffResult(
      handoff.handoffId,
      '第四季度三项核心交付物已完成核对。',
      'org-qinghe',
    )
    expect(completed.state).toBe('completed_pending_share_choice')
    expect(completed.shareChoice).toBe('pending_choice')
    expect(requestCloudProjectPublication).not.toHaveBeenCalled()

    // Workbench surfaces pending handoff to the employee.
    const wb = await service.getEmployeeWorkbench(emp.id)
    expect(wb.orgHandoffs.map(h => h.handoffId)).toContain('hnd-q4-brief')

    // 4. Explicit 'share' delivers once through desktopIm CloudProjectPublicationRecordClient; retry is at-most-once!
    const delivered = await service.resolveEmployeeOrgHandoffShare(handoff.handoffId, 'share', 'org-qinghe')
    expect(delivered.duplicateSuppressed).toBe(false)
    expect(delivered.record.state).toBe('delivered')
    expect(delivered.record.shareChoice).toBe('explicitly_shared')
    expect(delivered.record.linkedPublicationId).toBe('pub-for-handoff:hnd-q4-brief')
    expect(requestCloudProjectPublication).toHaveBeenCalledTimes(1)

    const retried = await service.resolveEmployeeOrgHandoffShare(handoff.handoffId, 'share', 'org-qinghe')
    expect(retried.duplicateSuppressed).toBe(true)
    expect(retried.record.deliveredReceiptId).toBe(delivered.record.deliveredReceiptId)
    expect(requestCloudProjectPublication).toHaveBeenCalledTimes(1)

    // 5. Explicit 'withhold' keeps result local with zero delivery.
    const h2 = await service.createEmployeeOrgHandoff({
      handoffId: 'hnd-withhold',
      organizationId: 'org-qinghe',
      requester: { memberId: 'member-alice' },
      assignee: { memberId: 'member-bob', employeeId: emp.id },
      task: '起草内部备注',
      resultDestination: { kind: 'project_publication', destinationId: 'project:proj-beta' },
    })
    await service.recordEmployeeOrgHandoffResult(h2.handoffId, '仅本地保留草稿', 'org-qinghe')
    const withheld = await service.resolveEmployeeOrgHandoffShare(h2.handoffId, 'withhold', 'org-qinghe')
    expect(withheld.record.state).toBe('withheld')
    expect(withheld.record.shareChoice).toBe('withheld')
    expect(requestCloudProjectPublication).toHaveBeenCalledTimes(1)

    // 6. Revocation between handoff and delivery blocks delivery and records 'revoked'.
    const h3 = await service.createEmployeeOrgHandoff({
      handoffId: 'hnd-revoked',
      organizationId: 'org-qinghe',
      requester: { memberId: 'member-alice' },
      assignee: { memberId: 'member-bob', employeeId: emp.id },
      task: '准备外发简报',
      resultDestination: { kind: 'project_publication', destinationId: 'project:proj-beta' },
    })
    await service.recordEmployeeOrgHandoffResult(h3.handoffId, '简报内容', 'org-qinghe')
    revokedEmployeeIds = [emp.id]
    await expect(service.resolveEmployeeOrgHandoffShare(h3.handoffId, 'share', 'org-qinghe')).rejects.toThrow(/access_revoked/u)
    expect(service.getOrgHandoffSync(h3.handoffId)?.state).toBe('revoked')
    expect(requestCloudProjectPublication).toHaveBeenCalledTimes(1)

    // 7. Cross-org tenant change between handoff and delivery also blocks delivery cleanly.
    revokedEmployeeIds = []
    const h4 = await service.createEmployeeOrgHandoff({
      handoffId: 'hnd-org-switch',
      organizationId: 'org-qinghe',
      requester: { memberId: 'member-alice' },
      assignee: { memberId: 'member-bob', employeeId: emp.id },
      task: '核查切换组织防护',
      resultDestination: { kind: 'project_publication', destinationId: 'project:proj-beta' },
    })
    await service.recordEmployeeOrgHandoffResult(h4.handoffId, '待切换组织结果', 'org-qinghe')
    activeTenantId = 'org-other'
    await expect(service.resolveEmployeeOrgHandoffShare(h4.handoffId, 'share', 'org-qinghe')).rejects.toThrow(/cross_organization_denied/u)
    expect(service.getOrgHandoffSync(h4.handoffId)?.state).toBe('revoked')
  })
})
