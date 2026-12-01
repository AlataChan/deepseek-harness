// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ImSettings, type ImSettingsActions } from '../src/client/ImSettings.tsx'
import { en, zh, type ImLocaleKey } from '../src/client/locales.ts'
import type {
  BeginPairingInput,
  ConfirmPairingInput,
  ConnectionConfig,
  ImChannel,
  ImSnapshot,
} from '../src/schema.ts'

afterEach(cleanup)
function fixture() {
  const row: ImSnapshot = {
    channel: 'feishu',
    config: {
      appId: 'app',
      tenantId: 'org',
      chatId: 'chat',
      senderId: 'person',
      cwd: '/workspace',
      provider: 'fixture',
      model: 'model',
    },
    enabled: false,
    phase: 'off',
    error: null,
    secretConfigured: true,
  }
  const actions: ImSettingsActions = {
    pickDirectory: vi.fn(async () => null),
    list: vi.fn(async () => [row, { ...row, channel: 'dingtalk' }]),
    providers: vi.fn(async () => ['fixture']),
    models: vi.fn(async () => ['model']),
    save: vi.fn(async (channel: ImChannel, config: ConnectionConfig) => ({ ...row, channel, config })),
    test: vi.fn(async () => row),
    setEnabled: vi.fn(async (_channel: ImChannel, enabled: boolean) => ({ ...row, enabled, phase: enabled ? 'connected' : 'off' })),
    beginPairing: vi.fn(async (channel: ImChannel, input: BeginPairingInput) => ({
      ...row,
      channel,
      pairing: {
        attemptId: '11111111-1111-4111-8111-111111111111',
        status: 'listening' as const,
        appId: input.appId,
        expectedChatId: input.expectedChatId ?? null,
        code: 'OCTOPUS-ABCDEF-GHJKLM-NPQRST-UVWXYZ',
        expiresAt: '2026-12-01T00:05:00.000Z',
        detected: null,
        error: null,
      },
    })),
    cancelPairing: vi.fn(async (channel: ImChannel) => ({
      ...row,
      channel,
      pairing: {
        attemptId: '11111111-1111-4111-8111-111111111111',
        status: 'cancelled' as const,
        appId: 'app',
        expectedChatId: null,
        code: null,
        expiresAt: '2026-12-01T00:05:00.000Z',
        detected: null,
        error: null,
      },
    })),
    confirmPairing: vi.fn(async (channel: ImChannel, input: ConfirmPairingInput) => ({
      ...row,
      channel,
      enabled: false,
      secretConfigured: true,
      config: {
        appId: 'cli_new',
        tenantId: 'tenant_det',
        chatId: 'oc_det',
        senderId: 'ou_det',
        cwd: input.cwd,
        provider: input.provider,
        model: input.model,
      },
    })),
    participantRoomStatus: vi.fn(async () => ({ configured: false })),
  }
  return { actions, row }
}
function locale(dictionary: typeof en) { return (key: ImLocaleKey) => dictionary[key] }

describe('desktop IM settings', () => {
  for (const dictionary of [en, zh]) {
    it(`shows saved bindings, explicit re-pair, resident boundary notice, and manual fallback with 18 unique aria-describedby hints in ${dictionary.nav}`, async () => {
      const { actions } = fixture()
      vi.mocked(actions.participantRoomStatus!).mockResolvedValue({ configured: true })
      const { container } = render(<ImSettings actions={actions} t={locale(dictionary)} />)
      const feishuCard = (await screen.findByRole('heading', { name: dictionary.feishu })).closest('article')!
      const dingtalkCard = screen.getByRole('heading', { name: dictionary.dingtalk }).closest('article')!

      // Resident service notice and configured resident hint are shown.
      expect(container.textContent).toContain(dictionary.residentNotice)
      await waitFor(() => { expect(container.textContent).toContain(dictionary.residentConfigured) })

      // Saved bindings display exact IDs + explicit Re-pair; manual setup starts collapsed.
      expect(within(feishuCard).getByText(dictionary.savedBindingTitle)).toBeTruthy()
      expect(within(feishuCard).getByRole('button', { name: dictionary.rePair })).toBeTruthy()
      expect(within(feishuCard).queryByLabelText(dictionary.tenantId)).toBeNull()

      // Expand Manual setup / Advanced settings on both cards to verify all 8 fields + test button have unique aria-describedby hints.
      fireEvent.click(within(feishuCard).getByRole('button', { name: dictionary.manualToggle }))
      fireEvent.click(within(dingtalkCard).getByRole('button', { name: dictionary.manualToggle }))

      const describedIds = new Set<string>()
      const checkDescribed = (control: HTMLElement, expectedText: string) => {
        const describedBy = control.getAttribute('aria-describedby')
        expect(describedBy).toBeTruthy()
        expect(describedIds.has(describedBy!)).toBe(false)
        describedIds.add(describedBy!)
        const hintEl = document.getElementById(describedBy!)
        expect(hintEl?.textContent).toBe(expectedText)
      }

      checkDescribed(within(feishuCard).getByLabelText(dictionary.appIdFeishu), dictionary.appIdHelpFeishu)
      checkDescribed(within(feishuCard).getByLabelText(dictionary.secretFeishu), dictionary.secretSavedHelpFeishu)
      checkDescribed(within(feishuCard).getByLabelText(dictionary.tenantId), dictionary.tenantIdHelpFeishu)
      checkDescribed(within(feishuCard).getByLabelText(dictionary.chatId), dictionary.chatIdHelpFeishu)
      checkDescribed(within(feishuCard).getByLabelText(dictionary.senderId), dictionary.senderIdHelpFeishu)
      checkDescribed(within(feishuCard).getByLabelText(dictionary.cwd), dictionary.cwdHelp)
      checkDescribed(within(feishuCard).getByLabelText(dictionary.provider), dictionary.providerHelp)
      checkDescribed(within(feishuCard).getByLabelText(dictionary.model), dictionary.modelHelp)
      checkDescribed(within(feishuCard).getByRole('button', { name: dictionary.test }), dictionary.testNote)

      checkDescribed(within(dingtalkCard).getByLabelText(dictionary.appIdDingtalk), dictionary.appIdHelpDingtalk)
      checkDescribed(within(dingtalkCard).getByLabelText(dictionary.secretDingtalk), dictionary.secretSavedHelpDingtalk)
      checkDescribed(within(dingtalkCard).getByLabelText(dictionary.tenantId), dictionary.tenantIdHelpDingtalk)
      checkDescribed(within(dingtalkCard).getByLabelText(dictionary.chatId), dictionary.chatIdHelpDingtalk)
      checkDescribed(within(dingtalkCard).getByLabelText(dictionary.senderId), dictionary.senderIdHelpDingtalk)
      checkDescribed(within(dingtalkCard).getByLabelText(dictionary.cwd), dictionary.cwdHelp)
      checkDescribed(within(dingtalkCard).getByLabelText(dictionary.provider), dictionary.providerHelp)
      checkDescribed(within(dingtalkCard).getByLabelText(dictionary.model), dictionary.modelHelp)
      checkDescribed(within(dingtalkCard).getByRole('button', { name: dictionary.test }), dictionary.testNote)

      // 8 fields + 1 test button per channel = 18 unique hint IDs.
      expect(describedIds.size).toBe(18)

      for (const input of container.querySelectorAll<HTMLInputElement>('input[type=password]')) {
        expect(input.value).toBe('')
        expect(input.required).toBe(false)
      }
      expect(actions.setEnabled).not.toHaveBeenCalled()
    })
  }

  it('defaults first-time setup to guided pairing, keeps Feishu 企业编号 in manual setup, and runs full guided pairing + copy + confirmation', async () => {
    const unconfiguredFeishu: ImSnapshot = {
      channel: 'feishu', config: null, enabled: false, phase: 'off', error: null, secretConfigured: false,
    }
    const unconfiguredDingtalk: ImSnapshot = {
      channel: 'dingtalk', config: null, enabled: false, phase: 'off', error: null, secretConfigured: false,
    }
    const { actions } = fixture()
    vi.mocked(actions.list).mockResolvedValue([unconfiguredFeishu, unconfiguredDingtalk])
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })

    const { container } = render(<ImSettings actions={actions} t={locale(zh)} />)
    const feishuCard = (await screen.findByRole('heading', { name: zh.feishu })).closest('article')!
    const dingtalkCard = screen.getByRole('heading', { name: zh.dingtalk }).closest('article')!

    // Intro names 这台电脑 + keeping Octopus open + Feishu random-client resident warning.
    expect(container.textContent).toContain('在这台电脑')
    expect(container.textContent).toContain('Octopus 打开')
    expect(container.textContent).toContain('随机发给其中一个在线客户端')

    // Default first-time view shows Guided pairing (App ID, Secret, Optional Expected Chat ID, Generate code), NOT raw 企业编号 hint.
    expect(within(feishuCard).getByRole('button', { name: zh.generateCode })).toBeTruthy()
    expect(within(dingtalkCard).getByRole('button', { name: zh.generateCode })).toBeTruthy()
    expect(feishuCard.textContent).not.toContain('企业编号')
    expect(within(feishuCard).getByLabelText(zh.expectedChatId)).toBeTruthy()
    expect(within(dingtalkCard).getByLabelText(zh.expectedChatId)).toBeTruthy()

    // First-time secrets are required.
    expect(within(feishuCard).getByLabelText<HTMLInputElement>(zh.secretFeishu).required).toBe(true)
    expect(within(dingtalkCard).getByLabelText<HTMLInputElement>(zh.secretDingtalk).required).toBe(true)

    // Step 1: enter Feishu app ID, secret, optional expected chat ID -> click Generate pairing code.
    fireEvent.change(within(feishuCard).getByLabelText(zh.appIdFeishu), { target: { value: 'cli_new' } })
    fireEvent.change(within(feishuCard).getByLabelText(zh.secretFeishu), { target: { value: 'sec_pair' } })
    fireEvent.change(within(feishuCard).getByLabelText(zh.expectedChatId), { target: { value: 'oc_det' } })
    fireEvent.click(within(feishuCard).getByRole('button', { name: zh.generateCode }))

    await waitFor(() => {
      expect(actions.beginPairing).toHaveBeenCalledWith('feishu', {
        appId: 'cli_new',
        secret: 'sec_pair',
        expectedChatId: 'oc_det',
      })
    })
    // Copyable single-use code appears and copies on click.
    expect(await within(feishuCard).findByText('OCTOPUS-ABCDEF-GHJKLM-NPQRST-UVWXYZ')).toBeTruthy()
    fireEvent.click(within(feishuCard).getByRole('button', { name: zh.copyCode }))
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('OCTOPUS-ABCDEF-GHJKLM-NPQRST-UVWXYZ')
      expect(within(feishuCard).getByRole('button', { name: zh.copiedCode })).toBeTruthy()
    })

    // Simulate Host poll returning matched identity.
    const matchedSnapshot: ImSnapshot = {
      channel: 'feishu',
      config: null,
      enabled: false,
      phase: 'off',
      error: null,
      secretConfigured: false,
      pairing: {
        attemptId: '11111111-1111-4111-8111-111111111111',
        status: 'matched',
        appId: 'cli_new',
        expectedChatId: 'oc_det',
        code: null,
        expiresAt: '2026-12-01T00:05:00.000Z',
        detected: { appId: 'cli_new', tenantId: 'tenant_det', chatId: 'oc_det', senderId: 'ou_det' },
        error: null,
      },
    }
    vi.mocked(actions.list).mockResolvedValue([matchedSnapshot, unconfiguredDingtalk])

    await waitFor(() => {
      expect(within(feishuCard).getByText(zh.pairingMatchedTitle)).toBeTruthy()
      expect(within(feishuCard).getByText('tenant_det')).toBeTruthy()
      expect(within(feishuCard).getByText('oc_det')).toBeTruthy()
      expect(within(feishuCard).getByText('ou_det')).toBeTruthy()
    }, { timeout: 2500 })

    // Confirm button requires local workspace, provider, and model before saving.
    const confirmBtn = within(feishuCard).getByRole('button', { name: zh.confirmBinding })
    expect(confirmBtn.hasAttribute('disabled')).toBe(true)
    fireEvent.change(within(feishuCard).getByLabelText(zh.cwd), { target: { value: '/ws/feishu' } })
    fireEvent.change(within(feishuCard).getByLabelText(zh.provider), { target: { value: 'fixture' } })
    fireEvent.change(within(feishuCard).getByLabelText(zh.model), { target: { value: 'model' } })
    expect(confirmBtn.hasAttribute('disabled')).toBe(false)

    fireEvent.click(confirmBtn)
    await waitFor(() => {
      expect(actions.confirmPairing).toHaveBeenCalledWith('feishu', {
        attemptId: '11111111-1111-4111-8111-111111111111',
        cwd: '/ws/feishu',
        provider: 'fixture',
        model: 'model',
      })
    })
    // Saved OFF; explicit Enable button is now ready and was never called automatically.
    expect(actions.setEnabled).not.toHaveBeenCalled()
    expect(within(feishuCard).getByText(zh.savedBindingTitle)).toBeTruthy()
    expect(within(feishuCard).getByRole('button', { name: zh.enable }).hasAttribute('disabled')).toBe(false)

    // Expanding Manual setup / Advanced settings exposes exact Feishu 企业编号 + DingTalk hints and unchanged save payload.
    fireEvent.click(within(feishuCard).getByRole('button', { name: zh.manualToggle }))
    fireEvent.click(within(dingtalkCard).getByRole('button', { name: zh.manualToggle }))
    expect(feishuCard.textContent).toContain('header.tenant_key')
    expect(feishuCard.textContent).toContain('企业编号')
    expect(feishuCard.textContent).toContain('事件日志检索')
    expect(feishuCard.textContent).toContain('message.chat_id')
    expect(feishuCard.textContent).toContain('sender.sender_id.open_id')
    expect(dingtalkCard.textContent).toContain('senderCorpId')
    expect(dingtalkCard.textContent).toContain('chatbotCorpId')
    expect(dingtalkCard.textContent).toContain('conversationId')
    expect(dingtalkCard.textContent).toContain('senderId')
    expect(dingtalkCard.textContent).toContain('senderStaffId')

    fireEvent.change(within(dingtalkCard).getByLabelText(zh.appIdDingtalk), { target: { value: 'ding_a1' } })
    fireEvent.change(within(dingtalkCard).getByLabelText(zh.secretDingtalk), { target: { value: 'sec_d1' } })
    fireEvent.change(within(dingtalkCard).getByLabelText(zh.tenantId), { target: { value: 'corp_1' } })
    fireEvent.change(within(dingtalkCard).getByLabelText(zh.chatId), { target: { value: 'cid_1' } })
    fireEvent.change(within(dingtalkCard).getByLabelText(zh.senderId), { target: { value: 'uid_1' } })
    fireEvent.change(within(dingtalkCard).getByLabelText(zh.cwd), { target: { value: '/ws/ding' } })
    fireEvent.change(within(dingtalkCard).getByLabelText(zh.provider), { target: { value: 'fixture' } })
    fireEvent.change(within(dingtalkCard).getByLabelText(zh.model), { target: { value: 'model' } })
    fireEvent.click(within(dingtalkCard).getByRole('button', { name: zh.save }))

    await waitFor(() => {
      expect(actions.save).toHaveBeenCalledWith(
        'dingtalk',
        {
          appId: 'ding_a1',
          tenantId: 'corp_1',
          chatId: 'cid_1',
          senderId: 'uid_1',
          cwd: '/ws/ding',
          provider: 'fixture',
          model: 'model',
        },
        'sec_d1',
      )
    })
  })

  it('requires disabling before re-pair, reuses blank stored secret only for the same app, reflects timeout/cancel/failure, and cancels active listening on unmount', async () => {
    const { actions, row } = fixture()
    const enabledFeishu: ImSnapshot = { ...row, enabled: true, phase: 'connected' }
    const expiredDingtalk: ImSnapshot = {
      ...row,
      channel: 'dingtalk',
      pairing: {
        attemptId: '22222222-2222-4222-8222-222222222222',
        status: 'expired',
        appId: 'app',
        expectedChatId: null,
        code: null,
        expiresAt: '2026-12-01T00:05:00.000Z',
        detected: null,
        error: null,
      },
    }
    vi.mocked(actions.list).mockResolvedValue([enabledFeishu, expiredDingtalk])
    const view = render(<ImSettings actions={actions} t={locale(en)} />)
    const feishuCard = (await screen.findByRole('heading', { name: en.feishu })).closest('article')!
    const dingtalkCard = screen.getByRole('heading', { name: en.dingtalk }).closest('article')!

    // Active running channel disables Re-pair and explains to disable first.
    expect(within(feishuCard).getByRole('button', { name: en.rePair }).hasAttribute('disabled')).toBe(true)
    expect(feishuCard.textContent).toContain(en.disableToRepair)

    // DingTalk shows timeout alert, allows blank stored secret for the same saved app, and requires a new secret if App ID changes!
    expect(within(dingtalkCard).getByText(en.pairingExpired)).toBeTruthy()
    const genBtn = within(dingtalkCard).getByRole('button', { name: en.generateCode })
    expect(genBtn.hasAttribute('disabled')).toBe(false)
    fireEvent.change(within(dingtalkCard).getByLabelText(en.appIdDingtalk), { target: { value: 'different_app' } })
    expect(genBtn.hasAttribute('disabled')).toBe(true)
    expect(dingtalkCard.textContent).toContain(en.secretNewAppDingtalk)

    // Restore same app ID -> start pairing -> unmount while listening cancels deterministically!
    fireEvent.change(within(dingtalkCard).getByLabelText(en.appIdDingtalk), { target: { value: 'app' } })
    fireEvent.click(genBtn)
    await waitFor(() => { expect(actions.beginPairing).toHaveBeenCalledWith('dingtalk', { appId: 'app', secret: '' }) })

    view.unmount()
    await waitFor(() => {
      expect(actions.cancelPairing).toHaveBeenCalledWith('dingtalk', '11111111-1111-4111-8111-111111111111')
    })
  })

  it('cancels unconfirmed matched pairing on unmount and surfaces actionable shutdown failure state', async () => {
    const { actions, row } = fixture()
    const matchedFeishu: ImSnapshot = {
      ...row,
      config: null,
      secretConfigured: false,
      pairing: {
        attemptId: '33333333-3333-4333-8333-333333333333',
        status: 'matched',
        appId: 'cli_matched',
        expectedChatId: null,
        code: null,
        expiresAt: '2026-12-01T00:05:00.000Z',
        detected: { appId: 'cli_matched', tenantId: 't1', chatId: 'c1', senderId: 'ou_1' },
        error: null,
      },
    }
    const shutdownDingtalk: ImSnapshot = {
      ...row,
      channel: 'dingtalk',
      pairing: {
        attemptId: '44444444-4444-4444-8444-444444444444',
        status: 'cancelled',
        appId: 'app',
        expectedChatId: null,
        code: null,
        expiresAt: '2026-12-01T00:05:00.000Z',
        detected: null,
        error: 'shutdown',
      },
    }
    vi.mocked(actions.list).mockResolvedValue([matchedFeishu, shutdownDingtalk])
    const view = render(<ImSettings actions={actions} t={locale(en)} />)
    const dingtalkCard = (await screen.findByRole('heading', { name: en.dingtalk })).closest('article')!

    // Shutdown failure displays actionable alert, disables new pairing/test/enable, and keeps Cancel pairing retryable.
    expect(within(dingtalkCard).getByText(en.pairingShutdownFailed)).toBeTruthy()
    expect(within(dingtalkCard).getByRole('button', { name: en.generateCode }).hasAttribute('disabled')).toBe(true)
    expect(within(dingtalkCard).getByRole('button', { name: en.test }).hasAttribute('disabled')).toBe(true)
    expect(within(dingtalkCard).getByRole('button', { name: en.enable }).hasAttribute('disabled')).toBe(true)
    expect(within(dingtalkCard).getByRole('button', { name: en.cancelPairing }).hasAttribute('disabled')).toBe(false)

    // Unmounting while matched cancels the unconfirmed attempt to clear matched identity and transient secret.
    view.unmount()
    await waitFor(() => {
      expect(actions.cancelPairing).toHaveBeenCalledWith('feishu', '33333333-3333-4333-8333-333333333333')
    })
  })

  it('tests a saved connection and toggles its actual Host action', async () => {
    const { actions } = fixture()
    render(<ImSettings actions={actions} t={locale(en)} />)
    const heading = await screen.findByRole('heading', { name: en.feishu })
    const card = heading.closest('article')!
    fireEvent.click(within(card).getByRole('button', { name: en.test }))
    await waitFor(() => { expect(actions.test).toHaveBeenCalledWith('feishu') })
    await waitFor(() => { expect(within(card).getByRole('button', { name: en.enable }).hasAttribute('disabled')).toBe(false) })
    fireEvent.click(within(card).getByRole('button', { name: en.enable }))
    await waitFor(() => { expect(actions.setEnabled).toHaveBeenCalledWith('feishu', true) })
    expect(await within(card).findByRole('button', { name: en.disable })).toBeTruthy()
  })

  it('retains entered manual settings after a failed save and never displays raw error diagnostics', async () => {
    const { actions } = fixture()
    vi.mocked(actions.save).mockRejectedValue(new Error('secret-bearing-sdk-response'))
    render(<ImSettings actions={actions} t={locale(en)} />)
    const card = (await screen.findByRole('heading', { name: en.feishu })).closest('article')!
    fireEvent.click(within(card).getByRole('button', { name: en.manualToggle }))
    fireEvent.change(within(card).getByLabelText(en.senderId), { target: { value: 'different-user' } })
    fireEvent.click(within(card).getByRole('button', { name: en.save }))
    expect(await within(card).findByRole('alert')).toBeTruthy()
    expect(within(card).getByLabelText<HTMLInputElement>(en.senderId).value).toBe('different-user')
    expect(screen.queryByText('secret-bearing-sdk-response')).toBeNull()
  })

  it('adopts normalized saved settings so connection testing becomes available after manual save', async () => {
    const { actions, row } = fixture()
    vi.mocked(actions.save).mockResolvedValue({ ...row, config: { ...row.config!, cwd: '/canonical/workspace' } })
    render(<ImSettings actions={actions} t={locale(en)} />)
    const card = (await screen.findByRole('heading', { name: en.feishu })).closest('article')!
    fireEvent.click(within(card).getByRole('button', { name: en.manualToggle }))
    fireEvent.change(within(card).getByLabelText(en.cwd), { target: { value: '/alias/workspace' } })
    fireEvent.click(within(card).getByRole('button', { name: en.save }))
    await waitFor(() => {
      expect(within(card).getByLabelText<HTMLInputElement>(en.cwd).value).toBe('/canonical/workspace')
      expect(within(card).getByRole('button', { name: en.test }).hasAttribute('disabled')).toBe(false)
    })
  })

  it('uses the existing folder chooser and retains its selected workspace as an unsaved draft', async () => {
    const { actions } = fixture()
    vi.mocked(actions.pickDirectory).mockResolvedValue('/selected/workspace')
    render(<ImSettings actions={actions} t={locale(en)} />)
    const card = (await screen.findByRole('heading', { name: en.feishu })).closest('article')!
    fireEvent.click(within(card).getByRole('button', { name: en.browse }))
    await waitFor(() => { expect(within(card).getByLabelText<HTMLInputElement>(en.cwd).value).toBe('/selected/workspace') })
    expect(actions.save).not.toHaveBeenCalled()
  })

  it('aligns manual secret required/placeholder/help and Save button with saved App ID and credential availability', async () => {
    const { actions, row } = fixture()
    const missingSecretDingtalk: ImSnapshot = { ...row, channel: 'dingtalk', secretConfigured: false }
    vi.mocked(actions.list).mockResolvedValue([row, missingSecretDingtalk])
    render(<ImSettings actions={actions} t={locale(en)} />)

    const feishuCard = (await screen.findByRole('heading', { name: en.feishu })).closest('article')!
    fireEvent.click(within(feishuCard).getByRole('button', { name: en.manualToggle }))
    const feishuSecret = within(feishuCard).getByLabelText<HTMLInputElement>(en.secretFeishu)
    expect(feishuSecret.required).toBe(false)
    expect(feishuSecret.placeholder).toBe(en.secretSaved)
    expect(feishuCard.textContent).toContain(en.secretSavedHelpFeishu)

    // Changing App ID requires a replacement secret and disables blank manual Save.
    fireEvent.change(within(feishuCard).getByLabelText(en.appIdFeishu), { target: { value: 'app-b' } })
    expect(feishuSecret.required).toBe(true)
    expect(feishuSecret.placeholder).toBe('')
    expect(feishuCard.textContent).toContain(en.secretNewAppFeishu)
    const saveBtn = within(feishuCard).getByRole('button', { name: en.save })
    expect(saveBtn.hasAttribute('disabled')).toBe(true)

    // Entering an explicit replacement secret enables manual Save and submits the new secret.
    fireEvent.change(feishuSecret, { target: { value: 'secret-b' } })
    expect(saveBtn.hasAttribute('disabled')).toBe(false)
    fireEvent.click(saveBtn)
    await waitFor(() => {
      expect(actions.save).toHaveBeenCalledWith('feishu', { ...row.config!, appId: 'app-b' }, 'secret-b')
    })

    // Missing credential on saved app also requires a secret in manual mode.
    const dingtalkCard = screen.getByRole('heading', { name: en.dingtalk }).closest('article')!
    fireEvent.click(within(dingtalkCard).getByRole('button', { name: en.manualToggle }))
    const dingSecret = within(dingtalkCard).getByLabelText<HTMLInputElement>(en.secretDingtalk)
    expect(dingSecret.required).toBe(true)
    expect(dingSecret.placeholder).toBe('')
    expect(dingtalkCard.textContent).toContain(en.secretHelpDingtalk)
    fireEvent.change(within(dingtalkCard).getByLabelText(en.senderId), { target: { value: 'edited-sender' } })
    expect(within(dingtalkCard).getByRole('button', { name: en.save }).hasAttribute('disabled')).toBe(true)
  })
})
