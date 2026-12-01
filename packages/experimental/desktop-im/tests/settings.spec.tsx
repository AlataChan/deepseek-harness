// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ImSettings, type ImSettingsActions } from '../src/client/ImSettings.tsx'
import { en, zh, type ImLocaleKey } from '../src/client/locales.ts'
import type { ImSnapshot, ImChannel, ConnectionConfig } from '../src/schema.ts'

afterEach(cleanup)
function fixture() {
  const row: ImSnapshot = { channel: 'feishu', config: { appId: 'app', tenantId: 'org', chatId: 'chat', senderId: 'person', cwd: '/workspace', provider: 'fixture', model: 'model' }, enabled: false, phase: 'off', error: null, secretConfigured: true }
  const actions: ImSettingsActions = {
    pickDirectory: vi.fn(async () => null),
    list: vi.fn(async () => [row, { ...row, channel: 'dingtalk' }]), providers: vi.fn(async () => ['fixture']), models: vi.fn(async () => ['model']),
    save: vi.fn(async (channel: ImChannel, config: ConnectionConfig) => ({ ...row, channel, config })), test: vi.fn(async () => row),
    setEnabled: vi.fn(async (_channel: ImChannel, enabled: boolean) => ({ ...row, enabled, phase: enabled ? 'connected' : 'off' })),
  }
  return { actions, row }
}
function locale(dictionary: typeof en) { return (key: ImLocaleKey) => dictionary[key] }

describe('desktop IM settings', () => {
  for (const dictionary of [en, zh]) {
    it(`shows both independent channel forms with platform-specific labels and unique aria-describedby hints in ${dictionary.nav}`, async () => {
      const { actions } = fixture()
      const { container } = render(<ImSettings actions={actions} t={locale(dictionary)} />)
      const feishuCard = (await screen.findByRole('heading', { name: dictionary.feishu })).closest('article')!
      const dingtalkCard = screen.getByRole('heading', { name: dictionary.dingtalk }).closest('article')!

      // Platform-specific credential labels and associated hints on every required field.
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

  it('requires first-time secrets with exact field hints and keeps save/test/enable action payloads unchanged', async () => {
    const unconfiguredFeishu: ImSnapshot = {
      channel: 'feishu', config: null, enabled: false, phase: 'off', error: null, secretConfigured: false,
    }
    const unconfiguredDingtalk: ImSnapshot = {
      channel: 'dingtalk', config: null, enabled: false, phase: 'off', error: null, secretConfigured: false,
    }
    const { actions } = fixture()
    vi.mocked(actions.list).mockResolvedValue([unconfiguredFeishu, unconfiguredDingtalk])
    const { container } = render(<ImSettings actions={actions} t={locale(zh)} />)

    const feishuCard = (await screen.findByRole('heading', { name: zh.feishu })).closest('article')!
    const dingtalkCard = screen.getByRole('heading', { name: zh.dingtalk }).closest('article')!

    // Intro names 这台电脑 + keeping Octopus open; test button is 测试平台连接.
    expect(container.textContent).toContain('在这台电脑')
    expect(container.textContent).toContain('Octopus 打开')
    expect(within(feishuCard).getByRole('button', { name: '测试平台连接' })).toBeTruthy()

    // Exact required-field hints name official platform fields and negative guardrails.
    expect(feishuCard.textContent).toContain('header.tenant_key')
    expect(feishuCard.textContent).toContain('tenant_key')
    expect(feishuCard.textContent).toContain('企业编号')
    expect(feishuCard.textContent).toContain('事件日志检索')
    expect(feishuCard.textContent).toContain('message.chat_id')
    expect(feishuCard.textContent).toContain('sender.sender_id.open_id')
    expect(dingtalkCard.textContent).toContain('Client ID（AppKey）')
    expect(dingtalkCard.textContent).toContain('Client Secret（AppSecret）')
    expect(dingtalkCard.textContent).toContain('senderCorpId')
    expect(dingtalkCard.textContent).toContain('chatbotCorpId')
    expect(dingtalkCard.textContent).toContain('conversationId')
    expect(dingtalkCard.textContent).toContain('senderId')
    expect(dingtalkCard.textContent).toContain('senderStaffId')

    // First-time setup marks all 8 fields required, including secret.
    const feishuSecret = within(feishuCard).getByLabelText(zh.secretFeishu) as HTMLInputElement
    expect(feishuSecret.required).toBe(true)
    const dingtalkSecret = within(dingtalkCard).getByLabelText(zh.secretDingtalk) as HTMLInputElement
    expect(dingtalkSecret.required).toBe(true)

    // Saving Feishu submits the exact unchanged ConnectionConfig + secret payload.
    fireEvent.change(within(feishuCard).getByLabelText(zh.appIdFeishu), { target: { value: 'cli_a1' } })
    fireEvent.change(feishuSecret, { target: { value: 'sec_1' } })
    fireEvent.change(within(feishuCard).getByLabelText(zh.tenantId), { target: { value: 'tenant_1' } })
    fireEvent.change(within(feishuCard).getByLabelText(zh.chatId), { target: { value: 'oc_chat1' } })
    fireEvent.change(within(feishuCard).getByLabelText(zh.senderId), { target: { value: 'ou_user1' } })
    fireEvent.change(within(feishuCard).getByLabelText(zh.cwd), { target: { value: '/ws/feishu' } })
    fireEvent.change(within(feishuCard).getByLabelText(zh.provider), { target: { value: 'fixture' } })
    fireEvent.change(within(feishuCard).getByLabelText(zh.model), { target: { value: 'model' } })
    fireEvent.click(within(feishuCard).getByRole('button', { name: zh.save }))

    await waitFor(() => {
      expect(actions.save).toHaveBeenCalledWith(
        'feishu',
        {
          appId: 'cli_a1',
          tenantId: 'tenant_1',
          chatId: 'oc_chat1',
          senderId: 'ou_user1',
          cwd: '/ws/feishu',
          provider: 'fixture',
          model: 'model',
        },
        'sec_1',
      )
    })
  })
  it('tests a saved connection and toggles its actual Host action', async () => {
    const { actions } = fixture()
    render(<ImSettings actions={actions} t={locale(en)} />)
    const heading = await screen.findByRole('heading', { name: en.feishu })
    const card = heading.closest('article')!
    fireEvent.click(within(card).getByRole('button', { name: en.test }))
    await waitFor(() =>{  expect(actions.test).toHaveBeenCalledWith('feishu') })
    await waitFor(() =>{  expect(within(card).getByRole('button', { name: en.enable }).hasAttribute('disabled')).toBe(false) })
    fireEvent.click(within(card).getByRole('button', { name: en.enable }))
    await waitFor(() =>{  expect(actions.setEnabled).toHaveBeenCalledWith('feishu', true) })
    expect(await within(card).findByRole('button', { name: en.disable })).toBeTruthy()
  })
  it('retains entered settings after a failed save and never displays raw error diagnostics', async () => {
    const { actions } = fixture()
    vi.mocked(actions.save).mockRejectedValue(new Error('secret-bearing-sdk-response'))
    render(<ImSettings actions={actions} t={locale(en)} />)
    const card = (await screen.findByRole('heading', { name: en.feishu })).closest('article')!
    fireEvent.change(within(card).getByLabelText(en.senderId), { target: { value: 'different-user' } })
    fireEvent.click(within(card).getByRole('button', { name: en.save }))
    expect(await within(card).findByRole('alert')).toBeTruthy()
    expect((within(card).getByLabelText(en.senderId)).value).toBe('different-user')
    expect(screen.queryByText('secret-bearing-sdk-response')).toBeNull()
  })
  it('adopts normalized saved settings so connection testing becomes available after save', async () => {
    const { actions, row } = fixture()
    vi.mocked(actions.save).mockResolvedValue({ ...row, config: { ...row.config!, cwd: '/canonical/workspace' } })
    render(<ImSettings actions={actions} t={locale(en)} />)
    const card = (await screen.findByRole('heading', { name: en.feishu })).closest('article')!
    fireEvent.change(within(card).getByLabelText(en.cwd), { target: { value: '/alias/workspace' } })
    fireEvent.click(within(card).getByRole('button', { name: en.save }))
    await waitFor(() => {
      expect((within(card).getByLabelText(en.cwd)).value).toBe('/canonical/workspace')
      expect(within(card).getByRole('button', { name: en.test }).hasAttribute('disabled')).toBe(false)
    })
  })

  it('uses the existing folder chooser and retains its selected workspace as an unsaved draft', async () => {
    const { actions } = fixture()
    vi.mocked(actions.pickDirectory).mockResolvedValue('/selected/workspace')
    render(<ImSettings actions={actions} t={locale(en)} />)
    const card = (await screen.findByRole('heading', { name: en.feishu })).closest('article')!
    fireEvent.click(within(card).getByRole('button', { name: en.browse }))
    await waitFor(() => { expect((within(card).getByLabelText(en.cwd)).value).toBe('/selected/workspace') })
    expect(actions.save).not.toHaveBeenCalled()
  })

})
