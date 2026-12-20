// @vitest-environment jsdom
/**
 * Mounted Desktop IM client plugin regression verifying that Settings cloud enrollment,
 * invite completion, first-admin device registration, device revocation, and organization
 * disconnect all dispatch the `dsh:cloud-enrollment-changed` window event.
 */

import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import type { UiWorkspace } from '@deepseek-ai/dsh-client-ui-workspace/client'
import { apply as applyDesktopImClient, inject as desktopImInject } from '../src/client/index.ts'
import type { ImSettingsActions } from '../src/client/ImSettings.tsx'
import type { CloudOrgConnectionSummary } from '../src/cloud-publish-schema.ts'

const CAPABILITIES: NonNullable<CloudOrgConnectionSummary['capabilities']> = {
  protocolVersions: [1],
  manifestVersions: [1, 2, 3],
  runtimeVersion: '0.2.1-alpha.1',
  tenantId: 'tenant-b',
  platform: 'linux',
  installedTools: ['ask_user_question', 'read', 'write', 'edit', 'project_material_search', 'save_task_deliverable'],
  installedSkills: [],
  supportedStandingTeams: [],
  availableModelRoutes: [{ provider: 'deepseek-official', model: 'deepseek-flash' }],
  provisionedModelCredentialRefs: ['cred-deepseek-prod'],
  authorizedProjects: ['proj-b'],
  limits: { maxFiles: 64, maxFileBytes: 2_097_152, maxTotalBytes: 8_388_608, maxPromptChars: 32_768 },
}

const MEMBER_ORG_STATUS: CloudOrgConnectionSummary = {
  configured: true,
  connected: true,
  endpointUrl: 'https://127.0.0.1:8444',
  caCertPem: '-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----',
  serverCertSha256: 'a'.repeat(64),
  tenantId: 'tenant-b',
  organizationName: 'Octopus Phase B NGO',
  memberId: 'bob-manager',
  displayName: 'Bob Manager',
  role: 'member',
  deviceId: '11111111-1111-4111-8111-111111111111',
  deviceLabel: 'Bob Mac',
  publicKeyFingerprint: 'b'.repeat(64),
  authorizedProjects: ['proj-b'],
  negotiatedProtocolVersion: 1,
  capabilities: CAPABILITIES,
  pendingEnrollment: null,
  draft: null,
}

function isSettingsSectionInjected(
  value: Record<string, unknown>,
): value is Record<string, unknown> & { readonly actions: ImSettingsActions } {
  return 'actions' in value && typeof value.actions === 'object' && value.actions !== null
}

describe('Desktop IM client cloud enrollment events', () => {
  it('dispatches dsh:cloud-enrollment-changed when Settings completes enrollment, device revocation, or disconnect', async () => {
    const ctx = new Context()
    await ctx.plugin(SlotRegistry)
    const slots = ctx.get('slots') as SlotRegistry
    const locale = new LocaleRuntime(ctx)
    locale.setLocale('en')
    ctx.provide('locale', locale)
    const rpcCall = vi.fn(async (_route: string, method: string) => {
      if (method === 'desktopIm/enrollResidentAdmin') {
        return {
          ok: true as const,
          value: {
            configured: true,
            enrolled: true,
            endpointUrl: 'https://127.0.0.1:8444',
            tenantId: 'tenant-b',
            tokenId: 'tok-1',
            negotiatedProtocolVersion: 1,
            capabilities: CAPABILITIES,
            localFeishuAppId: null,
            localFeishuEnabled: false,
            localFeishuPairingActive: false,
            transferredApps: {},
          },
        }
      }
      return { ok: true as const, value: MEMBER_ORG_STATUS }
    })
    ctx.provide('connection', { isLoopback: true, rpc: { call: rpcCall } } as Partial<ConnectionHandle> as ConnectionHandle)
    ctx.provide('uiWorkspace', {
      startSession: vi.fn(),
      openSession: vi.fn(),
      pickDirectory: vi.fn(async () => null),
    } as Partial<UiWorkspace> as UiWorkspace)

    slots.register({
      name: 'root',
      children: {
        'settings.section': { kind: 'list', scope: 'root' },
        'shell.overlay': { kind: 'list', scope: 'root' },
      },
    } as never, () => null)
    await ctx.plugin({ inject: desktopImInject, apply: applyDesktopImClient })
    const entry = slots.entries('settings.section')[0]
    if (entry?.inject === undefined) throw new Error('expected settings.section registration with inject')
    const injected = entry.inject()
    expect(isSettingsSectionInjected(injected)).toBe(true)
    if (!isSettingsSectionInjected(injected)) throw new Error('expected settings.section actions')

    const cloud = injected.actions.cloud
    if (cloud?.org === undefined) throw new Error('expected settings.section cloud.org actions')

    let events = 0
    const onChanged = () => { events += 1 }
    window.addEventListener('dsh:cloud-enrollment-changed', onChanged)
    try {
      await cloud.enroll({
        bootstrapSecret: 'tok-1',
        label: 'Mac',
      })
      await cloud.org.completeInvite('enr-1')
      await cloud.org.saveFirstAdminDevice({
        source: 'native_ssh_bootstrap',
        endpointUrl: 'https://127.0.0.1:8444',
        caCertPem: '-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----',
        serverCertSha256: 'a'.repeat(64),
        tenantId: 'tenant-b',
        memberId: 'bob-manager',
        deviceId: 'dev-1',
        publicKeyFingerprint: 'b'.repeat(64),
        deviceToken: 'dsh-dev.tok',
      })
      await cloud.org.revokeOwnDevice('done')
      await cloud.org.disconnectOrg()
      expect(events).toBe(5)
    } finally {
      window.removeEventListener('dsh:cloud-enrollment-changed', onChanged)
      await ctx.fiber.dispose()
    }
  })
})
