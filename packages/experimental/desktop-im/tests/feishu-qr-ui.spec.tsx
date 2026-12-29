// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  FeishuQrActionError,
  ImSettings,
  WorkspacePermissionsError,
  feishuQrFailureKeys,
  type FeishuQrActions,
  type FeishuQrFailure,
  type ImSettingsActions,
} from '../src/client/ImSettings.tsx'
import { en, zh, type ImLocaleKey } from '../src/client/locales.ts'
import type {
  BeginFeishuQrInput,
  ConnectionConfig,
  ImChannel,
  ImSnapshot,
  RetryFeishuPendingInput,
} from '../src/schema.ts'

afterEach(cleanup)

function locale(dict: typeof en) {
  return (key: ImLocaleKey) => dict[key]
}

function makeFixture(initialFeishu: ImSnapshot, feishuQrOverrides: Partial<FeishuQrActions> = {}) {
  let currentFeishu = initialFeishu
  const dingtalk: ImSnapshot = {
    channel: 'dingtalk',
    config: null,
    enabled: false,
    secretConfigured: false,
    phase: 'off',
    error: null,
  }
  const rawBegin = feishuQrOverrides.begin ?? (async () => ({
    ...currentFeishu,
    feishuQr: {
      attemptId: '11111111-1111-4111-8111-111111111111',
      status: 'polling' as const,
      qrUrl: 'https://open.feishu.cn/page/launcher?user_code=UI123',
      expiresAt: '2026-12-28T10:10:00.000Z',
      domain: 'feishu' as const,
      appId: null,
      botName: null,
      pairingCode: null,
      missingScopes: [],
      ungrantedRequestedScopes: [],
      cancelledMayHaveCreatedApp: false,
      error: null,
    },
  }))
  const rawCancel = feishuQrOverrides.cancel ?? (async () => ({
    ...currentFeishu,
    feishuQr: {
      attemptId: '11111111-1111-4111-8111-111111111111',
      status: 'cancelled' as const,
      qrUrl: null,
      expiresAt: null,
      domain: 'feishu' as const,
      appId: null,
      botName: null,
      pairingCode: null,
      missingScopes: [],
      ungrantedRequestedScopes: [],
      cancelledMayHaveCreatedApp: true,
      error: null,
    },
  }))
  const rawRetry = feishuQrOverrides.retryPending ?? (async () => ({
    ...currentFeishu, enabled: true, phase: 'connected' as const, feishuQr: undefined,
  }))
  const rawDiscard = feishuQrOverrides.discardPending ?? (async () => ({
    ...currentFeishu, feishuQr: undefined,
  }))
  const feishuQr: FeishuQrActions = {
    begin: vi.fn(async (input: BeginFeishuQrInput) => { currentFeishu = await rawBegin(input); return currentFeishu }),
    cancel: vi.fn(async (attemptId?: string) => { currentFeishu = await rawCancel(attemptId); return currentFeishu }),
    retryPending: vi.fn(async (input?: RetryFeishuPendingInput) => { currentFeishu = await rawRetry(input); return currentFeishu }),
    discardPending: vi.fn(async () => { currentFeishu = await rawDiscard(); return currentFeishu }),
  }
  const actions: ImSettingsActions = {
    pickDirectory: vi.fn(async () => '/ws/private'),
    list: vi.fn(async () => [currentFeishu, dingtalk]),
    providers: vi.fn(async () => ['deepseek-official']),
    models: vi.fn(async () => ['deepseek-chat']),
    save: vi.fn(async (_c: ImChannel, config: ConnectionConfig) => { currentFeishu = { ...currentFeishu, config }; return currentFeishu }),
    test: vi.fn(async () => currentFeishu),
    setEnabled: vi.fn(async (_c: ImChannel, enabled: boolean) => {
      currentFeishu = { ...currentFeishu, enabled, phase: enabled ? 'connected' : 'off' }
      return currentFeishu
    }),
    beginPairing: vi.fn(async () => currentFeishu),
    cancelPairing: vi.fn(async () => currentFeishu),
    confirmPairing: vi.fn(async () => currentFeishu),
    feishuQr,
    participantRoomStatus: vi.fn(async () => ({ configured: false })),
  }
  return { actions, feishuQr }
}

describe('ImSettings Feishu one-scan QR onboarding UI', () => {
  for (const dict of [en, zh]) {
    it(`renders inline SVG QR via uqr, 0700 repair banner, and cancel notice in ${dict.nav}`, async () => {
      const initial: ImSnapshot = {
        channel: 'feishu',
        config: null,
        enabled: false,
        secretConfigured: false,
        phase: 'off',
        error: null,
      }
      let firstCall = true
      const { actions, feishuQr } = makeFixture(initial, {
        begin: vi.fn(async (input: BeginFeishuQrInput) => {
          if (firstCall && !input.fixWorkspacePermissions) {
            firstCall = false
            throw new WorkspacePermissionsError('/ws/shared', '755')
          }
          return {
            ...initial,
            feishuQr: {
              attemptId: '11111111-1111-4111-8111-111111111111',
              status: 'polling',
              qrUrl: 'https://open.feishu.cn/page/launcher?user_code=UI123',
              expiresAt: '2026-12-28T10:10:00.000Z',
              domain: 'feishu',
              appId: null,
              botName: null,
              pairingCode: null,
              missingScopes: [],
              ungrantedRequestedScopes: [],
              cancelledMayHaveCreatedApp: false,
              error: null,
            },
          }
        }),
      })

      render(<ImSettings actions={actions} t={locale(dict)} />)
      const feishuCard = (await screen.findByRole('heading', { name: dict.feishu })).closest('article')!

      fireEvent.change(within(feishuCard).getByLabelText(dict.cwd), { target: { value: '/ws/shared' } })
      fireEvent.change(within(feishuCard).getByLabelText(dict.provider), { target: { value: 'deepseek-official' } })
      fireEvent.change(within(feishuCard).getByLabelText(dict.model), { target: { value: 'deepseek-chat' } })

      // First click hits 0755 WorkspacePermissionsError -> displays 1-click 0700 repair action.
      fireEvent.click(within(feishuCard).getByRole('button', { name: dict.feishuQrStart }))
      expect(await within(feishuCard).findByText(dict.feishuQrWorkspaceFixTitle)).toBeTruthy()

      // Clicking repair sends fixWorkspacePermissions: true and renders inline SVG QR image!
      fireEvent.click(within(feishuCard).getByRole('button', { name: dict.feishuQrWorkspaceFixAction }))
      const qrImg = await within(feishuCard).findByAltText<HTMLImageElement>(dict.feishuQrAlt)
      expect(qrImg.src.startsWith('data:image/svg+xml;utf8,')).toBe(true)
      expect(within(feishuCard).getByRole('link', { name: dict.feishuQrOpenBrowser }).getAttribute('href'))
        .toBe('https://open.feishu.cn/page/launcher?user_code=UI123')
      expect(feishuQr.begin).toHaveBeenLastCalledWith({
        cwd: '/ws/shared',
        provider: 'deepseek-official',
        model: 'deepseek-chat',
        fixWorkspacePermissions: true,
      })

      // Cancelling displays honest mid-poll app-creation notice.
      fireEvent.click(within(feishuCard).getByRole('button', { name: dict.feishuQrCancel }))
      expect(await within(feishuCard).findByText(dict.feishuQrCancelledMayExist)).toBeTruthy()
    })
  }

  it('displays honest socket_connected vs verified_inbound badges and pending scope-repair / discard controls', async () => {
    const socketOnly: ImSnapshot = {
      channel: 'feishu',
      config: {
        appId: 'cli_live', tenantId: 't_1', chatId: 'oc_1', senderId: 'ou_1',
        cwd: '/ws', provider: 'deepseek-official', model: 'deepseek-chat',
      },
      enabled: true,
      secretConfigured: true,
      phase: 'connected',
      error: null,
      feishuQr: {
        attemptId: '22222222-2222-4222-8222-222222222222',
        status: 'scope_missing',
        qrUrl: null,
        expiresAt: null,
        domain: 'feishu',
        appId: 'cli_pending',
        botName: 'Pending Bot',
        pairingCode: null,
        missingScopes: ['im:message:send_as_bot'],
        ungrantedRequestedScopes: ['im:message:send_as_bot'],
        cancelledMayHaveCreatedApp: false,
        error: 'scope_missing',
      },
    }
    const { actions, feishuQr } = makeFixture(socketOnly)
    render(<ImSettings actions={actions} t={locale(zh)} />)
    const feishuCard = (await screen.findByRole('heading', { name: zh.feishu })).closest('article')!

    expect(within(feishuCard).getByText(zh.connectedSocketOnly)).toBeTruthy()
    expect(within(feishuCard).getByText(zh.feishuQrScopeMissingTitle)).toBeTruthy()
    expect(within(feishuCard).getByText('im:message:send_as_bot')).toBeTruthy()

    // Repair missing scopes calls begin with repairPendingApp: true.
    fireEvent.click(within(feishuCard).getByRole('button', { name: zh.feishuQrRepairScopes }))
    await waitFor(() => {
      expect(feishuQr.begin).toHaveBeenCalledWith({
        cwd: '/ws',
        provider: 'deepseek-official',
        model: 'deepseek-chat',
        repairPendingApp: true,
      })
    })

    // Verified inbound flips badge to connectedVerifiedInbound.
    const verified: ImSnapshot = { ...socketOnly, inboundVerified: true, feishuQr: undefined }
    vi.mocked(actions.list).mockResolvedValue([verified, {
      channel: 'dingtalk', config: null, enabled: false, secretConfigured: false, phase: 'off', error: null,
    }])
    cleanup()
    render(<ImSettings actions={actions} t={locale(zh)} />)
    const feishuCard2 = (await screen.findByRole('heading', { name: zh.feishu })).closest('article')!
    expect(within(feishuCard2).getByText(zh.connectedVerifiedInbound)).toBeTruthy()

    // Manual disclosure exposes Lark regional domain selector.
    fireEvent.click(within(feishuCard2).getByRole('button', { name: zh.manualToggle }))
    const domainSelect = within(feishuCard2).getByLabelText<HTMLSelectElement>(zh.feishuDomain)
    expect(domainSelect.value).toBe('feishu')
    fireEvent.change(domainSelect, { target: { value: 'lark' } })
    expect(domainSelect.value).toBe('lark')
  })

  it('covers awaiting_first_dm code copy, pending retry with 0700 fix, optional scopes note, discard, and expired/rejected alerts', async () => {
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })

    const awaitingSnap: ImSnapshot = {
      channel: 'feishu',
      config: null,
      enabled: false,
      secretConfigured: false,
      phase: 'off',
      error: null,
      feishuQr: {
        attemptId: '33333333-3333-4333-8333-333333333333',
        status: 'awaiting_first_dm',
        qrUrl: null,
        expiresAt: null,
        domain: 'lark',
        appId: 'cli_await',
        botName: 'Await Bot',
        pairingCode: 'OCTOPUS-AAAAAA-BBBBBB-CCCCCC-DDDDDD',
        missingScopes: [],
        ungrantedRequestedScopes: ['im:message.group_msg'],
        cancelledMayHaveCreatedApp: false,
        error: null,
      },
    }
    let firstRetry = true
    const { actions, feishuQr } = makeFixture(awaitingSnap, {
      retryPending: vi.fn(async (input?: RetryFeishuPendingInput) => {
        if (firstRetry && !input?.fixWorkspacePermissions) {
          firstRetry = false
          throw new WorkspacePermissionsError('/ws/shared', '755')
        }
        return { ...awaitingSnap, enabled: true, phase: 'connected', feishuQr: undefined }
      }),
    })

    render(<ImSettings actions={actions} t={locale(en)} />)
    const card = (await screen.findByRole('heading', { name: en.feishu })).closest('article')!
    expect(within(card).getByText(en.feishuQrAwaitingFirstDm)).toBeTruthy()
    expect(within(card).getByText('im:message.group_msg')).toBeTruthy()
    fireEvent.click(within(card).getByRole('button', { name: en.copyCode }))
    await waitFor(() => { expect(writeText).toHaveBeenCalledWith('OCTOPUS-AAAAAA-BBBBBB-CCCCCC-DDDDDD') })

    // Retry hits 0755 WorkspacePermissionsError -> 1-click fix calls retryPending with fixWorkspacePermissions: true.
    fireEvent.click(within(card).getByRole('button', { name: en.feishuQrRetryActivation }))
    expect(await within(card).findByText(en.feishuQrWorkspaceFixTitle)).toBeTruthy()
    fireEvent.click(within(card).getByRole('button', { name: en.feishuQrWorkspaceFixAction }))
    await waitFor(() => {
      expect(feishuQr.retryPending).toHaveBeenLastCalledWith(expect.objectContaining({
        fixWorkspacePermissions: true,
      }))
    })

    // Expired & rejected & discard states
    cleanup()
    const failedSnap: ImSnapshot = {
      ...awaitingSnap,
      feishuQr: { ...awaitingSnap.feishuQr!, status: 'failed', appId: 'cli_await', error: 'startup' },
    }
    const f2 = makeFixture(failedSnap)
    render(<ImSettings actions={f2.actions} t={locale(en)} />)
    const card2 = (await screen.findByRole('heading', { name: en.feishu })).closest('article')!
    fireEvent.click(within(card2).getByRole('button', { name: en.feishuQrDiscardPending }))
    await waitFor(() => { expect(f2.feishuQr.discardPending).toHaveBeenCalledTimes(1) })
  })

  it('covers activating, cancelled, expired, rejected, repair 0700 recovery, and manual Lark pairing branches', async () => {
    const baseQr = {
      attemptId: '44444444-4444-4444-8444-444444444444',
      qrUrl: null,
      expiresAt: null,
      domain: 'feishu' as const,
      appId: null,
      botName: null,
      pairingCode: null,
      missingScopes: [] as string[],
      ungrantedRequestedScopes: [] as string[],
      cancelledMayHaveCreatedApp: false,
      error: null as ImSnapshot['error'],
    }
    const baseSnap: ImSnapshot = {
      channel: 'feishu', config: null, enabled: false, secretConfigured: false, phase: 'off', error: null,
    }

    // 1. activating + cancelled (qr never shown) + expired + failed (rejected / network-after-qr / network-before-qr)
    for (const [qrPatch, expectedText] of [
      [{ status: 'activating' as const }, en.feishuQrActivating],
      [{ status: 'cancelled' as const, cancelledMayHaveCreatedApp: false }, en.feishuQrCancelled],
      [{ status: 'expired' as const }, en.feishuQrExpired],
      [{ status: 'failed' as const, error: 'rejected' as const }, en.feishuQrRejected],
      [{ status: 'failed' as const, error: 'network' as const, cancelledMayHaveCreatedApp: true }, en.feishuQrCancelledMayExist],
      [{ status: 'failed' as const, error: 'network' as const, cancelledMayHaveCreatedApp: false }, en.feishuQrFailed],
    ] as const) {
      cleanup()
      const f = makeFixture({ ...baseSnap, feishuQr: { ...baseQr, ...qrPatch } })
      render(<ImSettings actions={f.actions} t={locale(en)} />)
      const card = (await screen.findByRole('heading', { name: en.feishu })).closest('article')!
      expect(within(card).getByText(expectedText)).toBeTruthy()
    }

    // 2. repair scopes hitting 0755 WorkspacePermissionsError -> 1-click fix forwards repairPendingApp: true
    cleanup()
    let failRepairOnce = true
    const repairSnap: ImSnapshot = {
      ...baseSnap,
      feishuQr: { ...baseQr, status: 'scope_missing', appId: 'cli_rep', missingScopes: ['im:resource'], error: 'scope_missing' },
    }
    const fRepair = makeFixture(repairSnap, {
      begin: vi.fn(async (input: BeginFeishuQrInput) => {
        if (failRepairOnce && !input.fixWorkspacePermissions) {
          failRepairOnce = false
          throw new WorkspacePermissionsError('/ws/rep', '755')
        }
        return { ...repairSnap, feishuQr: { ...baseQr, status: 'polling', qrUrl: 'https://open.feishu.cn/page/launcher?user_code=REP' } }
      }),
    })
    render(<ImSettings actions={fRepair.actions} t={locale(en)} />)
    const repairCard = (await screen.findByRole('heading', { name: en.feishu })).closest('article')!
    fireEvent.change(within(repairCard).getByLabelText(en.cwd), { target: { value: '/ws/rep' } })
    fireEvent.change(within(repairCard).getByLabelText(en.provider), { target: { value: 'deepseek-official' } })
    fireEvent.change(within(repairCard).getByLabelText(en.model), { target: { value: 'deepseek-chat' } })
    fireEvent.click(within(repairCard).getByRole('button', { name: en.feishuQrRepairScopes }))
    expect(await within(repairCard).findByText(en.feishuQrWorkspaceFixTitle)).toBeTruthy()
    fireEvent.click(within(repairCard).getByRole('button', { name: en.feishuQrWorkspaceFixAction }))
    await waitFor(() => {
      expect(fRepair.feishuQr.begin).toHaveBeenLastCalledWith({
        cwd: '/ws/rep',
        provider: 'deepseek-official',
        model: 'deepseek-chat',
        fixWorkspacePermissions: true,
        repairPendingApp: true,
      })
    })

    // 3. retryPending with non-empty draft fields
    cleanup()
    const retrySnap: ImSnapshot = {
      ...baseSnap,
      feishuQr: { ...baseQr, status: 'failed', appId: 'cli_retry', error: 'startup' },
    }
    const fRetry = makeFixture(retrySnap)
    render(<ImSettings actions={fRetry.actions} t={locale(en)} />)
    const retryCard = (await screen.findByRole('heading', { name: en.feishu })).closest('article')!
    fireEvent.change(within(retryCard).getByLabelText(en.cwd), { target: { value: '/ws/custom' } })
    fireEvent.change(within(retryCard).getByLabelText(en.provider), { target: { value: 'deepseek-official' } })
    fireEvent.change(within(retryCard).getByLabelText(en.model), { target: { value: 'deepseek-chat' } })
    fireEvent.click(within(retryCard).getByRole('button', { name: en.feishuQrRetryActivation }))
    await waitFor(() => {
      expect(fRetry.feishuQr.retryPending).toHaveBeenCalledWith({
        cwd: '/ws/custom',
        provider: 'deepseek-official',
        model: 'deepseek-chat',
      })
    })

    // 4. Fresh unconfigured Feishu card: switch domain feishu -> lark -> feishu -> lark and trigger guided pairing with domain: 'lark'
    cleanup()
    const fLarkPair = makeFixture(baseSnap)
    render(<ImSettings actions={fLarkPair.actions} t={locale(en)} />)
    const larkCard = (await screen.findByRole('heading', { name: en.feishu })).closest('article')!
    const domainSel = within(larkCard).getByLabelText<HTMLSelectElement>(en.feishuDomain)
    fireEvent.change(domainSel, { target: { value: 'lark' } })
    expect(domainSel.value).toBe('lark')
    fireEvent.change(domainSel, { target: { value: 'feishu' } })
    expect(domainSel.value).toBe('feishu')
    fireEvent.change(domainSel, { target: { value: 'lark' } })
    fireEvent.change(within(larkCard).getByLabelText(en.appIdFeishu), { target: { value: 'cli_lark_pair' } })
    fireEvent.change(within(larkCard).getByLabelText(en.secretFeishu), { target: { value: 'sec_lark_pair' } })
    fireEvent.click(within(larkCard).getByRole('button', { name: en.generateCode }))
    await waitFor(() => {
      expect(fLarkPair.actions.beginPairing).toHaveBeenCalledWith('feishu', {
        appId: 'cli_lark_pair',
        secret: 'sec_lark_pair',
        domain: 'lark',
      })
    })
  })

  it('allows zero-config immediate QR scan without pre-filling workspace/model and supports 1-click post-connect apply', async () => {
    const emptyFeishu: ImSnapshot = {
      channel: 'feishu', config: null, enabled: false, secretConfigured: false, phase: 'off', error: null,
    }
    const { actions, feishuQr } = makeFixture(emptyFeishu)
    render(<ImSettings actions={actions} t={locale(zh)} />)
    const card = (await screen.findByRole('heading', { name: zh.feishu })).closest('article')!

    // Primary scan button is immediately enabled on first open without typing cwd/provider/model.
    const startBtn = within(card).getByRole<HTMLButtonElement>('button', { name: zh.feishuQrStart })
    expect(startBtn.disabled).toBe(false)
    expect(within(card).getByText(zh.feishuQrZeroConfigHint)).toBeTruthy()
    fireEvent.click(startBtn)
    await waitFor(() => {
      expect(feishuQr.begin).toHaveBeenCalledWith({})
    })

    // Connected bot exposes direct 1-click applyExecutionSettings that saves and auto-reconnects when enabled.
    cleanup()
    const connected: ImSnapshot = {
      channel: 'feishu',
      config: {
        appId: 'cli_live', tenantId: 't_1', chatId: 'oc_1', senderId: 'ou_1',
        cwd: '/ws/standalone', provider: 'deepseek-official', model: 'deepseek-chat',
      },
      enabled: true,
      secretConfigured: true,
      phase: 'connected',
      inboundVerified: true,
      error: null,
    }
    const fLive = makeFixture(connected)
    render(<ImSettings actions={fLive.actions} t={locale(zh)} />)
    const liveCard = (await screen.findByRole('heading', { name: zh.feishu })).closest('article')!
    const applyBtn = within(liveCard).getByRole<HTMLButtonElement>('button', { name: zh.applyExecutionSettings })
    expect(applyBtn.disabled).toBe(true)

    fireEvent.change(within(liveCard).getByLabelText(zh.cwd), { target: { value: '/ws/project-a' } })
    expect(applyBtn.disabled).toBe(false)
    fireEvent.click(applyBtn)
    await waitFor(() => {
      expect(fLive.actions.save).toHaveBeenCalledWith('feishu', expect.objectContaining({ cwd: '/ws/project-a' }), '')
      expect(fLive.actions.setEnabled).toHaveBeenCalledWith('feishu', true)
    })
  })

  it('adopts the scan-promoted config without dirty state and applies edits preserving identity and domain', async () => {
    const emptyFeishu: ImSnapshot = {
      channel: 'feishu', config: null, enabled: false, secretConfigured: false, phase: 'off', error: null,
    }
    const { actions, feishuQr } = makeFixture(emptyFeishu)
    render(<ImSettings actions={actions} t={locale(zh)} />)
    const card = (await screen.findByRole('heading', { name: zh.feishu })).closest('article')!

    fireEvent.click(within(card).getByRole('button', { name: zh.feishuQrStart }))
    const qrImg = await within(card).findByAltText<HTMLImageElement>(zh.feishuQrAlt)
    expect(qrImg.src.startsWith('data:image/svg+xml;utf8,')).toBe(true)
    expect(feishuQr.begin).toHaveBeenCalledWith({})
    expect(within(card).queryByRole('button', { name: zh.applyExecutionSettings })).toBeNull()

    // The Host promotes the scanned app: the next list poll carries a populated config.
    const promoted: ConnectionConfig = {
      appId: 'cli_scanned', tenantId: 't_scan', chatId: 'oc_scan', senderId: 'ou_scan',
      cwd: '/ws/standalone', provider: 'deepseek-official', model: 'deepseek-chat', domain: 'lark',
    }
    const completed: ImSnapshot = {
      channel: 'feishu', config: promoted, enabled: true, secretConfigured: true, phase: 'connected', error: null,
    }
    vi.mocked(actions.list).mockResolvedValue([completed, {
      channel: 'dingtalk', config: null, enabled: false, secretConfigured: false, phase: 'off', error: null,
    }])

    const applyBtn = await within(card).findByRole<HTMLButtonElement>(
      'button', { name: zh.applyExecutionSettings }, { timeout: 4000 },
    )
    const cwdInput = within(card).getByLabelText<HTMLInputElement>(zh.cwd)
    const modelInput = within(card).getByLabelText<HTMLInputElement>(zh.model)
    await waitFor(() => { expect(cwdInput.value).toBe('/ws/standalone') })
    expect(modelInput.value).toBe('deepseek-chat')
    expect(applyBtn.disabled).toBe(true)

    fireEvent.change(cwdInput, { target: { value: '/ws/project-b' } })
    fireEvent.change(modelInput, { target: { value: 'deepseek-reasoner' } })
    expect(applyBtn.disabled).toBe(false)
    fireEvent.click(applyBtn)
    await waitFor(() => {
      expect(actions.save).toHaveBeenCalledWith('feishu', {
        appId: 'cli_scanned',
        tenantId: 't_scan',
        chatId: 'oc_scan',
        senderId: 'ou_scan',
        cwd: '/ws/project-b',
        provider: 'deepseek-official',
        model: 'deepseek-reasoner',
        domain: 'lark',
      }, '')
      expect(actions.setEnabled).toHaveBeenCalledWith('feishu', true)
    })
  }, 15_000)

  for (const dict of [en, zh]) {
    it(`renders structured QR refusal copy for every FeishuQrActionError reason in ${dict.nav}`, async () => {
      const reasons: readonly FeishuQrFailure[] = ['provider-unconfigured', 'pending-exists', 'pairing-active', 'network']
      for (const reason of reasons) {
        cleanup()
        const emptyFeishu: ImSnapshot = {
          channel: 'feishu', config: null, enabled: false, secretConfigured: false, phase: 'off', error: null,
        }
        const { actions } = makeFixture(emptyFeishu, {
          begin: vi.fn(async () => { throw new FeishuQrActionError(reason) }),
        })
        render(<ImSettings actions={actions} t={locale(dict)} />)
        const card = (await screen.findByRole('heading', { name: dict.feishu })).closest('article')!
        fireEvent.click(within(card).getByRole('button', { name: dict.feishuQrStart }))
        const alert = await within(card).findByText(dict[feishuQrFailureKeys[reason]])
        expect(alert.getAttribute('role')).toBe('alert')
        expect(within(card).queryByText(dict.failed)).toBeNull()
      }
    })
  }
})
