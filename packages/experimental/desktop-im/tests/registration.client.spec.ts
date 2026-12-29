import { expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { resolveSlotLabel } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-experimental-client-ui-assistants/types'
import { apply, inject } from '../src/client/index.ts'
import {
  FeishuQrActionError,
  WorkspacePermissionsError,
  feishuQrFailureKeys,
  type FeishuQrFailure,
  type ImSettingsActions,
} from '../src/client/ImSettings.tsx'
import type { ImNotices } from '../src/client/ImToast.tsx'
import { zh } from '../src/client/locales.ts'
import type { CloudEntitySlotInjected } from '../src/client/CloudEntitySlotActions.tsx'
import type { CloudPublishDraft } from '../src/cloud-publish-schema.ts'

function isEntitySlotInjected(
  value: Record<string, unknown>,
): value is Record<string, unknown> & CloudEntitySlotInjected {
  return typeof value.getOrgStatus === 'function'
    && typeof value.listRequests === 'function'
    && typeof value.saveDraft === 'function'
}

it('contributes the visible IM navigation entry and withdraws it with its toast on disposal', async () => {
  const ctx = new Context()
  try {
    await ctx.plugin(SlotRegistry)
    const slots = ctx.get('slots') as SlotRegistry
    const locale = new LocaleRuntime(ctx)
    locale.setLocale('zh'); ctx.provide('locale', locale)
    ctx.provide('uiWorkspace', { pickDirectory: vi.fn() })
    ctx.provide('connection', { rpc: { call: vi.fn() } })
    slots.register({ name: 'root', children: {
      'settings.section': { kind: 'list', scope: 'root' },
      'shell.overlay': { kind: 'list', scope: 'root' },
    } } as never, () => null)
    const plugin = ctx.plugin({ inject, apply })
    await plugin
    const section = slots.entries('settings.section')[0]!
    expect(section.options.id).toBe('desktop-im')
    expect(resolveSlotLabel(section.options.label)).toBe('IM 接入')
    expect(slots.entries('shell.overlay')).toHaveLength(1)
    await plugin.dispose()
    expect(slots.entries('settings.section')).toHaveLength(0)
    expect(slots.entries('shell.overlay')).toHaveLength(0)
  } finally { await ctx.fiber.dispose() }
})

it('independently attaches and withdraws employee and standing-team cloud publish slots via ctx.slots', async () => {
  const ctx = new Context()
  try {
    await ctx.plugin(SlotRegistry)
    const slots = ctx.get('slots') as SlotRegistry
    const locale = new LocaleRuntime(ctx)
    locale.setLocale('zh')
    ctx.provide('locale', locale)
    ctx.provide('uiWorkspace', { pickDirectory: vi.fn() })
    ctx.provide('connection', { rpc: { call: vi.fn() } })

    // 1. desktop-im loads cleanly even when assistants slots are NOT declared!
    const imPlugin = ctx.plugin({ inject, apply })
    await imPlugin

    // 2. Late-mounting assistants slots attaches BOTH employee and standing-team publish entries.
    const disposeAssistantsHost = slots.register({
      name: 'root',
      children: {
        'assistants.directory.actions': { kind: 'list', scope: 'root' },
        'assistants.detail.actions': { kind: 'list', scope: 'root' },
        'assistants.team.header.actions': { kind: 'list', scope: 'root' },
      },
    } as never, () => null)

    expect(slots.entries('assistants.directory.actions').map(e => e.options.id)).toEqual(['desktop-im-shared-employees'])
    expect(slots.entries('assistants.detail.actions').map(e => e.options.id)).toEqual(['desktop-im-cloud-publish-employee'])
    expect(slots.entries('assistants.team.header.actions').map(e => e.options.id)).toEqual(['desktop-im-cloud-publish-team'])

    // 3. Disposing desktop-im cleanly withdraws BOTH slot contributions while assistants host remains live!
    await imPlugin.dispose()
    expect(slots.entries('assistants.directory.actions')).toHaveLength(0)
    expect(slots.entries('assistants.detail.actions')).toHaveLength(0)
    expect(slots.entries('assistants.team.header.actions')).toHaveLength(0)

    disposeAssistantsHost()
  } finally { await ctx.fiber.dispose() }
})

it('wires employee and standing-team publish slots to typed desktopIm/getCloudOrgConnectionStatus remote', async () => {
  const ctx = new Context()
  try {
    await ctx.plugin(SlotRegistry)
    const slots = ctx.get('slots') as SlotRegistry
    const locale = new LocaleRuntime(ctx)
    locale.setLocale('zh')
    ctx.provide('locale', locale)
    ctx.provide('uiWorkspace', { pickDirectory: vi.fn() })
    const orgSummary = {
      configured: true,
      connected: true,
      endpointUrl: 'https://127.0.0.1:8444',
      caCertPem: '-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----',
      serverCertSha256: 'a'.repeat(64),
      tenantId: 'tenant-eco',
      organizationName: '绿水公益基金会',
      memberId: 'mem-admin',
      displayName: '林青',
      role: 'admin' as const,
      deviceId: '77777777-7777-4777-8777-777777777777',
      deviceLabel: 'Admin Mac',
      publicKeyFingerprint: 'b'.repeat(64),
      authorizedProjects: ['proj-river'],
      negotiatedProtocolVersion: 1,
      capabilities: null,
      pendingEnrollment: null,
      draft: null,
    }
    const call = vi.fn(async (endpoint: string, method: string, payload: { args: Record<string, unknown> }) => {
      expect(endpoint).toBe('/api')
      if (method === 'desktopIm/getCloudOrgConnectionStatus') {
        return { ok: true, value: orgSummary }
      }
      if (method === 'desktopIm/listCloudPublicationRequests') {
        return {
          ok: true,
          value: {
            tenantId: 'tenant-eco',
            organizationName: '绿水公益基金会',
            isHostAdmin: true,
            pendingCount: 0,
            totalCount: 0,
            requests: [],
          },
        }
      }
      if (method === 'desktopIm/saveCloudPublishDraft') {
        return { ok: true, value: { ...orgSummary, draft: payload.args.draft } }
      }
      throw new Error(`Unexpected RPC method: ${method}`)
    })
    ctx.provide('connection', { rpc: { call } })

    const disposeAssistantsHost = slots.register({
      name: 'root',
      children: {
        'assistants.directory.actions': { kind: 'list', scope: 'root' },
        'assistants.detail.actions': { kind: 'list', scope: 'root' },
        'assistants.team.header.actions': { kind: 'list', scope: 'root' },
      },
    } as never, () => null)

    const imPlugin = ctx.plugin({ inject, apply })
    await imPlugin

    const empEntry = slots.entries('assistants.detail.actions')[0]
    const teamEntry = slots.entries('assistants.team.header.actions')[0]
    expect(empEntry?.inject).toBeTypeOf('function')
    expect(teamEntry?.inject).toBeTypeOf('function')

    for (const [entry, draft] of [
      [empEntry!, {
        sourceKind: 'employee',
        sourceId: 'emp-river',
        sourceName: '巡河专员',
        selectedRelativePaths: [],
        audienceScope: 'narrow',
        savedAt: '2026-12-02T00:00:00.000Z',
      }],
      [teamEntry!, {
        sourceKind: 'standing_team',
        sourceId: 'team-doc',
        sourceName: '公文团队',
        selectedRelativePaths: [],
        audienceScope: 'narrow',
        savedAt: '2026-12-02T00:00:00.000Z',
      }],
    ] satisfies Array<[typeof empEntry, CloudPublishDraft]>) {
      const injected = entry.inject!()
      expect(isEntitySlotInjected(injected)).toBe(true)
      if (!isEntitySlotInjected(injected)) throw new Error('Missing entity slot operations')
      const status = await injected.getOrgStatus()
      expect(status.connected).toBe(true)
      expect(status.role).toBe('admin')
      const inbox = await injected.listRequests()
      expect(inbox.tenantId).toBe('tenant-eco')
      const saved = await injected.saveDraft(draft)
      expect(saved.draft?.sourceId).toBe(draft.sourceId)
    }

    const calledMethods = call.mock.calls.map(args => args[1])
    expect(calledMethods.filter(m => m === 'desktopIm/getCloudOrgConnectionStatus')).toHaveLength(2)
    expect(calledMethods).not.toContain('desktopIm/getCloudOrgStatus')
    expect(calledMethods.filter(m => m === 'desktopIm/listCloudPublicationRequests')).toHaveLength(2)
    expect(calledMethods.filter(m => m === 'desktopIm/saveCloudPublishDraft')).toHaveLength(2)

    await imPlugin.dispose()
    disposeAssistantsHost()
  } finally { await ctx.fiber.dispose() }
})

it('wires settings.section feishuQr RPCs and maps workspace-permissions-insecure to WorkspacePermissionsError', async () => {
  const ctx = new Context()
  try {
    await ctx.plugin(SlotRegistry)
    const slots = ctx.get('slots') as SlotRegistry
    const locale = new LocaleRuntime(ctx)
    locale.setLocale('zh')
    ctx.provide('locale', locale)
    ctx.provide('uiWorkspace', { pickDirectory: vi.fn() })

    const baseSnap = {
      channel: 'feishu' as const,
      config: null,
      enabled: false,
      secretConfigured: false,
      phase: 'off' as const,
      error: null,
    }
    let failInsecureOnce = true
    const call = vi.fn(async (_endpoint: string, method: string, _payload: { args: Record<string, unknown> }) => {
      if (method === 'desktopIm/beginFeishuQr' && failInsecureOnce) {
        failInsecureOnce = false
        return {
          ok: false,
          error: {
            code: 'desktopIm/workspace-permissions-insecure',
            message: 'Workspace permissions must be 0700',
            details: { cwd: '/tmp/shared-ws', modeOctal: '755' },
          },
        }
      }
      return { ok: true, value: baseSnap }
    })
    ctx.provide('connection', { rpc: { call } })

    slots.register({
      name: 'root',
      children: {
        'settings.section': { kind: 'list', scope: 'root' },
        'shell.overlay': { kind: 'list', scope: 'root' },
      },
    } as never, () => null)

    const plugin = ctx.plugin({ inject, apply })
    await plugin
    const section = slots.entries('settings.section')[0]!
    const injected = section.inject!() as { actions: ImSettingsActions }
    const qr = injected.actions.feishuQr!

    await expect(qr.begin({
      cwd: '/tmp/shared-ws',
      provider: 'deepseek-official',
      model: 'deepseek-chat',
    })).rejects.toSatisfy(
      (err: unknown) => err instanceof WorkspacePermissionsError && err.cwd === '/tmp/shared-ws' && err.modeOctal === '755',
    )

    await qr.begin({
      cwd: '/tmp/shared-ws',
      provider: 'deepseek-official',
      model: 'deepseek-chat',
      fixWorkspacePermissions: true,
    })
    await qr.cancel()
    await qr.cancel('11111111-1111-4111-8111-111111111111')
    await qr.retryPending()
    await qr.retryPending({ fixWorkspacePermissions: true })
    await qr.discardPending()

    expect(call.mock.calls.map(c => [c[1], c[2]?.args])).toEqual([
      ['desktopIm/beginFeishuQr', { input: { cwd: '/tmp/shared-ws', provider: 'deepseek-official', model: 'deepseek-chat' } }],
      ['desktopIm/beginFeishuQr', { input: { cwd: '/tmp/shared-ws', provider: 'deepseek-official', model: 'deepseek-chat', fixWorkspacePermissions: true } }],
      ['desktopIm/cancelFeishuQr', {}],
      ['desktopIm/cancelFeishuQr', { attemptId: '11111111-1111-4111-8111-111111111111' }],
      ['desktopIm/retryFeishuPendingActivation', {}],
      ['desktopIm/retryFeishuPendingActivation', { input: { fixWorkspacePermissions: true } }],
      ['desktopIm/discardFeishuPending', {}],
    ])
    await plugin.dispose()
  } finally { await ctx.fiber.dispose() }
})

it('keeps the generic failed toast away from 0700 refusals and maps structured QR codes to localized toasts', async () => {
  const ctx = new Context()
  try {
    await ctx.plugin(SlotRegistry)
    const slots = ctx.get('slots') as SlotRegistry
    const locale = new LocaleRuntime(ctx)
    locale.setLocale('zh')
    ctx.provide('locale', locale)
    ctx.provide('uiWorkspace', { pickDirectory: vi.fn() })

    let nextError: { code: string; message: string; details: Record<string, unknown> } | null = null
    const call = vi.fn(async (_endpoint: string, _method: string, _payload: { args: Record<string, unknown> }) => {
      if (nextError === null) throw new Error('Test did not stage an RPC error')
      return { ok: false, error: nextError }
    })
    ctx.provide('connection', { rpc: { call } })
    slots.register({
      name: 'root',
      children: {
        'settings.section': { kind: 'list', scope: 'root' },
        'shell.overlay': { kind: 'list', scope: 'root' },
      },
    } as never, () => null)

    const plugin = ctx.plugin({ inject, apply })
    await plugin
    const injected = slots.entries('settings.section')[0]!.inject!() as { actions: ImSettingsActions }
    const qr = injected.actions.feishuQr!
    const { notices } = slots.entries('shell.overlay')[0]!.inject!() as { notices: ImNotices }

    nextError = {
      code: 'desktopIm/workspace-permissions-insecure',
      message: 'Workspace permissions must be 0700',
      details: { cwd: '/tmp/shared-ws', modeOctal: '755' },
    }
    await expect(qr.begin({ cwd: '/tmp/shared-ws' })).rejects.toBeInstanceOf(WorkspacePermissionsError)
    await expect(qr.retryPending()).rejects.toBeInstanceOf(WorkspacePermissionsError)
    expect(notices.snapshot()).toBeNull()

    const cases: ReadonlyArray<[string, FeishuQrFailure]> = [
      ['desktopIm/provider-unconfigured', 'provider-unconfigured'],
      ['desktopIm/feishu-qr-pending-exists', 'pending-exists'],
      ['desktopIm/feishu-qr-pairing-active', 'pairing-active'],
      ['desktopIm/feishu-qr-network', 'network'],
    ]
    for (const [code, reason] of cases) {
      nextError = { code, message: 'refused', details: {} }
      for (const operation of [() => qr.begin({}), () => qr.retryPending()]) {
        await expect(operation()).rejects.toSatisfy(
          (err: unknown) => err instanceof FeishuQrActionError && err.reason === reason,
        )
        const key = feishuQrFailureKeys[reason]
        expect(notices.snapshot()?.key).toBe(key)
        expect(zh[key]).not.toBe(zh.failed)
      }
    }

    // Unstructured refusals still flash the generic failure toast.
    nextError = { code: 'gateway/internal', message: 'boom', details: {} }
    await expect(qr.begin({})).rejects.toThrow()
    expect(notices.snapshot()?.key).toBe('failed')
    await plugin.dispose()
  } finally { await ctx.fiber.dispose() }
})
