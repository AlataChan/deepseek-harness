/** Installed IM settings discovery, decoupled employee/team slots, cloud v2 inbox/picker, and Client disposal through the production desktop page. */
import assert from 'node:assert/strict'

/** Exercise the installed settings section, cloud v2 inbox/picker, and decoupled employee/team publish slots without platform connections.
 * @param page - Production desktop page connected to the native carrier.
 * @param remote - Installed Host RPC invocation.
 * @returns Completion after settings discovery, slot verification, and live reload.
 */
export async function verifyDesktopImSection(page, remote) {
  const waitForSlots = async present => page.waitForFunction(expected => {
    const slots = window.__nativeModules.entries.loader.ctx.get('slots')
    const hasSettings = slots.entries('settings.section').some(row => row.options.id === 'desktop-im')
    const hasEmployeeSlot = slots.entries('assistants.detail.actions').some(row => row.options.id === 'desktop-im-cloud-publish-employee')
    const hasTeamSlot = slots.entries('assistants.team.header.actions').some(row => row.options.id === 'desktop-im-cloud-publish-team')
    return hasSettings === expected && hasEmployeeSlot === expected && hasTeamSlot === expected
  }, present)

  const open = async () => {
    await page.getByRole('button', { name: /^(Settings|设置)$/ }).first().click()
    const dialog = page.getByRole('dialog').filter({ has: page.getByRole('button', { name: /^(IM 接入|IM integrations)$/ }) })
    await dialog.waitFor()
    await dialog.getByRole('button', { name: /^(IM 接入|IM integrations)$/ }).click()
    for (const name of [/^(飞书|Feishu)$/, /^(钉钉|DingTalk)$/]) {
      const card = dialog.getByRole('article').filter({ has: page.getByRole('heading', { name }) })
      await card.waitFor()
      assert.equal(await card.locator('input[type=password]').count(), 1)
      assert.equal(await card.getByRole('button', { name: /^(选择工作目录|Choose workspace folder)$/ }).count(), 1)
      assert.equal(await card.getByRole('button', { name: /^(生成配对码|Generate pairing code)$/ }).count(), 1)
      assert.equal(await card.getByRole('button', { name: /^(手动配置 \/ 高级设置|Manual setup \/ Advanced settings)$/ }).count(), 1)
    }

    // Verify v2 cloud onboarding, interactive file picker, server-backed inbox + request-ID lookup, and SSH install tab.
    const tabbar = dialog.getByTestId('cloud-v2-tabbar')
    await tabbar.waitFor()
    await dialog.getByTestId('cloud-invite-code-input').waitFor()

    await dialog.getByTestId('cloud-tab-review').click()
    await dialog.getByTestId('cloud-release-review-form').waitFor()
    await dialog.getByTestId('review-file-picker').waitFor()
    assert.equal(await dialog.getByTestId('review-audience-select').inputValue(), 'narrow')

    await dialog.getByTestId('cloud-tab-inbox').click()
    await dialog.getByTestId('cloud-approval-inbox').waitFor()
    await dialog.getByTestId('cloud-inbox-lookup-input').waitFor()

    await dialog.getByTestId('cloud-tab-install').click()
    await dialog.locator('[data-testid="cloud-ssh-install-panel"], [data-testid="ssh-install-isolation-unavailable"]').first().waitFor()

    await dialog.getByTestId('cloud-tab-connect').click()

    const beforeManualText = await dialog.textContent()
    assert(beforeManualText && /(随机发给其中一个在线客户端|one random connected client)/.test(beforeManualText),
      'IM settings must show the Feishu single-client resident service boundary notice')
    assert(!beforeManualText.includes('企业编号'), 'Feishu 企业编号 helper must stay inside Manual setup')
    // Expand Manual setup / Advanced settings on both forms to verify exact manual fallback fields and localized hints.
    const manualButtons = dialog.getByRole('button', { name: /^(手动配置 \/ 高级设置|Manual setup \/ Advanced settings)$/ })
    await manualButtons.nth(0).click()
    await manualButtons.nth(1).click()
    const afterManualText = await dialog.textContent()
    assert(afterManualText && afterManualText.includes('header.tenant_key') && afterManualText.includes('企业编号'),
      'Feishu manual fallback must expose header.tenant_key and the 企业编号 distinction')
    assert(afterManualText && afterManualText.includes('senderCorpId') && afterManualText.includes('senderStaffId'),
      'DingTalk manual fallback must expose senderCorpId and senderStaffId guardrails')
    await dialog.getByRole('combobox', { name: /模型服务商|Model provider/ }).first().selectOption('deepseek-official')
    await dialog.locator('datalist option').first().waitFor({ state: 'attached' })
  }

  await waitForSlots(true)
  const notice = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: /^(Preview Notice|预览.*)$/ }) })
  if (await notice.isVisible().catch(() => false)) {
    await notice.getByRole('button', { name: /^(Continue|继续)$/ }).click()
    await notice.waitFor({ state: 'hidden' })
  }
  await open()
  assert((await remote('desktopIm/list')).every(row => row.enabled === false))
  await page.screenshot({ path: '/tmp/dsh-im-native-settings.png' })
  await page.keyboard.press('Escape')

  // Verify decoupled employee & standing-team cloud publish entry slots inside the Assistants view + draft persistence!
  const assistantsNav = page.getByRole('button', { name: /^(Assistants|员工|数字员工)$/ }).first()
  if (await assistantsNav.isVisible().catch(() => false)) {
    const createdEmp = await remote('assistants/createProfile', {
      options: {
        name: 'WebView Cloud Slot Employee',
        responsibility: 'Verify decoupled cloud publish slot',
        instructions: 'Stay concise.',
      },
    })
    const createdTeam = await remote('assistants/createTeamFromTemplate', {
      templateId: 'document',
      options: {
        coordinatorProfileId: createdEmp.id,
        name: 'WebView Cloud Slot Team',
      },
    })
    const teamId = createdTeam.team?.id ?? createdTeam.id
    await assistantsNav.click()
    await page.getByText('WebView Cloud Slot Employee').first().waitFor({ timeout: 15000 })
    // Open employee detail drawer -> click decoupled employee cloud publish slot -> draft persisted!
    const empCard = page.locator('div, article, li').filter({ hasText: 'WebView Cloud Slot Employee' })
      .filter({ has: page.getByRole('button', { name: /^(Details|详情)$/ }) }).last()
    await empCard.getByRole('button', { name: /^(Details|详情)$/ }).click()
    const empSlotBtn = page.getByTestId(`cloud-slot-publish-employee-${createdEmp.id}`)
    await empSlotBtn.waitFor({ timeout: 10000 })
    await empSlotBtn.click()
    await page.getByTestId('cloud-slot-draft-saved').waitFor({ timeout: 10000 })
    const orgAfterEmp = await remote('desktopIm/getCloudOrgConnectionStatus', {})
    assert.equal(orgAfterEmp.draft?.sourceKind, 'employee', 'Employee slot click must persist employee publish draft')
    assert.equal(orgAfterEmp.draft?.sourceId, createdEmp.id)
    // Clicking the slot opens Settings -> IM integrations best-effort; close Settings dialog and Assistant Details drawer cleanly.
    const settingsAfterEmp = page.getByRole('dialog').filter({ has: page.getByRole('button', { name: /^(IM 接入|IM integrations)$/ }) })
    if (await settingsAfterEmp.isVisible({ timeout: 2000 }).catch(() => false)) {
      await settingsAfterEmp.getByRole('button', { name: /^(Close|关闭)$/ }).first().click()
      await settingsAfterEmp.waitFor({ state: 'hidden', timeout: 5000 })
    }
    const drawerDialog = page.getByRole('dialog').filter({ hasText: 'WebView Cloud Slot Employee' }).first()
    if (await drawerDialog.isVisible().catch(() => false)) {
      await drawerDialog.getByRole('button', { name: /^(Cancel|取消|Close|关闭|✕)$/ }).first().click()
      await drawerDialog.waitFor({ state: 'hidden', timeout: 5000 })
    }
    // Open supported standing team -> click decoupled standing-team cloud publish slot -> draft persisted!
    const teamCard = page.locator('div, article, li').filter({ hasText: 'WebView Cloud Slot Team' })
      .filter({ has: page.getByRole('button', { name: /^(Details|详情)$/ }) }).last()
    await teamCard.getByRole('button', { name: /^(Details|详情)$/ }).click()
    const teamSlotBtn = page.getByTestId(`cloud-slot-publish-team-${teamId}`)
    await teamSlotBtn.waitFor({ timeout: 10000 })
    await teamSlotBtn.click()
    await page.getByTestId('cloud-slot-draft-saved').waitFor({ timeout: 10000 })
    const orgAfterTeam = await remote('desktopIm/getCloudOrgConnectionStatus', {})
    assert.equal(orgAfterTeam.draft?.sourceKind, 'standing_team', 'Team slot click must persist standing team publish draft')
    assert.equal(orgAfterTeam.draft?.sourceId, teamId)
    const settingsAfterTeam = page.getByRole('dialog').filter({ has: page.getByRole('button', { name: /^(IM 接入|IM integrations)$/ }) })
    if (await settingsAfterTeam.isVisible({ timeout: 2000 }).catch(() => false)) {
      await settingsAfterTeam.getByRole('button', { name: /^(Close|关闭)$/ }).first().click()
      await settingsAfterTeam.waitFor({ state: 'hidden', timeout: 5000 })
    }
    const cancelTeam = page.getByRole('button', { name: /^(Cancel|返回|取消)$/ }).first()
    if (await cancelTeam.isVisible().catch(() => false)) {
      await cancelTeam.click()
    }
    await page.evaluate(() => {
      window.__nativeModules.entries.loader.ctx.get('layout').selectPanel(null)
    })
    await remote('desktopIm/clearCloudPublishDraft', {})
  }

  // Verify live plugin disposal removes settings + BOTH employee/team slots cleanly, and reload restores all three!
  const name = '@deepseek-ai/dsh-experimental-desktop-im'
  assert.equal((await remote('pluginManager/setBundleEnabled', { name, enabled: false })).application, 'applied')
  await waitForSlots(false)
  assert.equal((await remote('pluginManager/setBundleEnabled', { name, enabled: true })).application, 'applied')
  await waitForSlots(true)
  await open()
  await page.keyboard.press('Escape')
  console.log('READY: installed IM settings, cloud v2 inbox/picker, decoupled employee/team publish slots, and live disposal/reload passed')
}
