/** Installed IM settings discovery, decoupled employee/team slots, cloud v2 inbox/picker, and Client disposal through the production desktop page. */
import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/** Exercise the installed settings section, cloud v2 inbox/picker, and decoupled employee/team publish slots without platform connections.
 * @param page - Production desktop page connected to the native carrier.
 * @param remote - Installed Host RPC invocation.
 * @param workspace - Temporary workspace owned by the installed-carrier verifier.
 * @returns Completion after settings discovery, slot verification, and live reload.
 */
export async function verifyDesktopImSection(page, remote, workspace) {
  const waitForSlots = async present => page.waitForFunction(expected => {
    const slots = window.__nativeModules.entries.loader.ctx.get('slots')
    const hasSettings = slots.entries('settings.section').some(row => row.options.id === 'desktop-im')
    const hasEmployeeSlot = slots.entries('assistants.detail.actions').some(row => row.options.id === 'desktop-im-cloud-publish-employee')
    const hasTeamSlot = slots.entries('assistants.team.header.actions').some(row => row.options.id === 'desktop-im-cloud-publish-team')
    const hasCatalog = slots.entries('assistants.directory.actions').some(row => row.options.id === 'desktop-im-shared-employees')
    return hasCatalog === expected && hasSettings === expected && hasEmployeeSlot === expected && hasTeamSlot === expected
  }, present)

  const open = async (exercisePicker = false) => {
    await page.getByRole('button', { name: /^(Settings|设置)$/ }).first().click()
    const dialog = page.getByRole('dialog').filter({ has: page.getByRole('button', { name: /^(IM 接入|IM integrations)$/ }) })
    await dialog.waitFor()
    await dialog.getByRole('button', { name: /^(IM 接入|IM integrations)$/ }).click()
    for (const [isFeishu, name] of [[true, /^(飞书|Feishu)$/], [false, /^(钉钉|DingTalk)$/]]) {
      const card = dialog.getByRole('article').filter({ has: page.getByRole('heading', { name }) })
      await card.waitFor()
      assert.equal(await card.locator('input[type=password]').count(), 1)
      assert.equal(await card.getByRole('button', { name: /^(选择工作目录|Choose workspace folder)$/ }).count(), 1)
      if (isFeishu) {
        assert.equal(
          await card.getByRole('button', { name: /^(飞书扫码一键创建并连接|Create & connect via Feishu QR)$/ }).count(),
          1,
        )
        const legacyDisclosure = card.locator('details')
        assert.equal(await legacyDisclosure.count(), 1)
        assert.equal(await legacyDisclosure.getAttribute('open'), null)
        await legacyDisclosure.locator('summary').click()
        assert.equal(await card.getByRole('button', { name: /^(生成配对码|Generate pairing code)$/ }).count(), 1)
        await legacyDisclosure.locator('summary').click()
      } else {
        assert.equal(await card.getByRole('button', { name: /^(生成配对码|Generate pairing code)$/ }).count(), 1)
      }
      assert.equal(await card.getByRole('button', { name: /^(手动配置 \/ 高级设置|Manual setup \/ Advanced settings)$/ }).count(), 1)
    }

    // Verify v2 cloud onboarding, interactive file picker, server-backed inbox + request-ID lookup, and SSH install tab.
    const tabbar = dialog.getByTestId('cloud-v2-tabbar')
    await tabbar.waitFor()
    await dialog.getByTestId('cloud-invite-code-input').waitFor()

    await dialog.getByTestId('cloud-tab-review').click()
    await dialog.getByTestId('cloud-release-review-form').waitFor()
    const attachments = dialog.getByTestId('review-attachments')
    assert.equal(await attachments.getAttribute('open'), null)
    if (exercisePicker) {
      const folder = await realpath(await mkdtemp(join(workspace, 'octopus-publish-')))
      try {
        await writeFile(join(folder, 'guidelines.md'), 'Synthetic project notes.')
        await attachments.locator('summary').click()
        const pick = attachments.getByTestId('review-pick-folder')
        const chooser = page.getByRole('dialog', { name: /^(选择工作区目录|Select Workspace Directory)$/ })
        await pick.click()
        await chooser.getByRole('button', { name: /^(取消|Cancel)$/ }).click()
        assert.equal(await attachments.getByTestId('review-workspace-input').inputValue(), '')
        await pick.click()
        const editPath = /^(编辑路径|Edit path)$/
        await chooser.getByRole('button', { name: editPath }).click()
        const pathInput = chooser.getByRole('textbox', { name: editPath })
        await pathInput.fill(folder)
        await pathInput.press('Enter')
        await pathInput.waitFor({ state: 'hidden' })
        await chooser.getByRole('button', { name: /^(打开|Open)$/ }).click()
        const file = attachments.getByRole('checkbox', { name: /guidelines\.md/ })
        await file.waitFor()
        assert.equal(await attachments.getByTestId('review-workspace-input').inputValue(), folder)
        assert.equal(await file.isChecked(), false)
        await file.check()
        assert.equal(await file.isChecked(), true)
      } finally {
        await rm(folder, { recursive: true, force: true })
      }
    }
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
    return dialog
  }

  const closeSettings = async dialog => {
    await dialog.getByRole('button', { name: /^(Close|关闭)$/ }).first().click()
    await dialog.waitFor({ state: 'hidden', timeout: 10000 })
  }

  const requireAutoOpenedImSettingsOnConnectTab = async (expectedImNavLabel, expectedDraftName) => {
    const dialog = page.locator('[data-shortcut-modal="settings"]')
    await dialog.waitFor({ state: 'visible', timeout: 10000 })
    const activeNav = dialog.locator('nav button[aria-current="true"]').and(
      dialog.getByRole('button', { name: expectedImNavLabel, exact: true }),
    )
    await activeNav.waitFor({ state: 'visible', timeout: 10000 })
    await dialog.getByTestId('cloud-v2-tabbar').waitFor({ state: 'visible', timeout: 10000 })
    assert.equal(await dialog.getByTestId('cloud-tab-connect').getAttribute('aria-selected'), 'true',
      'Disconnected cloud settings must open on the Connect tab')
    const draftBanner = dialog.getByTestId('cloud-saved-draft-banner')
    await draftBanner.waitFor({ state: 'visible', timeout: 10000 })
    assert((await draftBanner.textContent())?.includes(expectedDraftName),
      `Connect tab saved-draft banner must name "${expectedDraftName}"`)
    return dialog
  }

  const openAssistantsViaSidebar = async labelPattern => {
    const nav = page.getByRole('navigation')
    const directBtn = nav.getByRole('button', { name: labelPattern }).first()
    if (await directBtn.isVisible().catch(() => false)) {
      await directBtn.waitFor({ state: 'visible', timeout: 15000 })
      await directBtn.click()
    } else {
      await nav.getByRole('button', { name: /^(More panels|更多面板)$/ }).click()
      await page.getByRole('menuitem', { name: labelPattern }).first().click()
    }
    const heading = page.getByRole('heading', { level: 1, name: labelPattern })
    await heading.waitFor({ state: 'visible', timeout: 15000 })
    return (await heading.textContent())?.trim() ?? ''
  }

  const returnToHomeViaSidebar = async () => {
    await page.getByRole('button', { name: /^(New session|新建会话)$/ }).first().click()
    await page.getByRole('heading', { level: 1, name: /^(Assistants|AI员工)$/ }).waitFor({ state: 'hidden', timeout: 10000 })
    await page.locator('[data-capability-strip]').waitFor({ state: 'visible', timeout: 10000 })
  }

  await waitForSlots(true)
  const notice = page.getByRole('dialog').filter({
    has: page.getByRole('heading', { name: /^(Preview Notice|预览版说明|预览.*)$/ }),
  })
  await notice.waitFor({ timeout: 3000 }).catch(() => {})
  if (await notice.isVisible().catch(() => false)) {
    await notice.getByRole('button', { name: /^(Continue|继续)$/ }).click()
    await notice.waitFor({ state: 'hidden' })
  }
  const initialSettingsDialog = await open(true)
  assert((await remote('desktopIm/list')).every(row => row.enabled === false))
  await page.screenshot({ path: '/tmp/dsh-im-native-settings.png' })
  await closeSettings(initialSettingsDialog)

  // Verify decoupled employee & standing-team cloud publish entry slots via normal UI paths + persisted source IDs.
  const initialLocale = await page.evaluate(() => window.__nativeModules.entries.loader.ctx.get('locale').getSnapshot().active)
  await remote('desktopIm/clearCloudPublishDraft', {})
  assert.equal((await remote('desktopIm/getCloudOrgConnectionStatus', {})).draft, null, 'Initial publish draft must be empty')

  const { employee, team } = await page.evaluate(async () => {
    const assistants = window.__nativeModules.entries.loader.ctx.remote.assistants
    const empRes = await assistants.createProfile({
      name: 'Synthetic Cloud Slot Employee',
      responsibility: 'Synthetic verification profile',
      instructions: 'Stay concise.',
    })
    if (!empRes.ok) throw new Error(`assistants.createProfile failed: ${empRes.error.message}`)
    const teamRes = await assistants.createTeamFromTemplate('document', {
      coordinatorProfileId: empRes.value.id,
      name: 'Synthetic Cloud Slot Team',
    })
    if (!teamRes.ok) throw new Error(`assistants.createTeamFromTemplate failed: ${teamRes.error.message}`)
    return { employee: empRes.value, team: teamRes.value.team }
  })
  assert.equal(typeof employee.id, 'string')
  assert(employee.id.length > 0, 'Synthetic employee must have a non-empty id')
  assert.equal(typeof team.id, 'string')
  assert(team.id.length > 0, 'Synthetic standing team must have a non-empty id')
  assert.equal(team.templateOrigin, 'document')

  try {
    // Entry point 1: English expanded sidebar Assistants -> Employee card Details -> Assistant Details drawer -> publish slot.
    await page.evaluate(() => {
      window.__nativeModules.entries.loader.ctx.get('locale').setLocale('en')
    })
    await page.waitForFunction(() => window.__nativeModules.entries.loader.ctx.get('locale').getSnapshot().active === 'en')
    await page.locator('button[aria-haspopup="dialog"]').filter({ hasText: /^Settings$/ }).first()
      .waitFor({ state: 'visible', timeout: 10000 })
    const empNavLabel = await openAssistantsViaSidebar(/^Assistants$/)
    assert.equal(empNavLabel, 'Assistants')
    await page.getByRole('button', { name: 'Organization employees', exact: true }).click()
    const directory = page.getByRole('dialog', { name: 'Organization employees', exact: true })
    await directory.getByText(/Join your organization in Settings/).waitFor()
    await directory.getByRole('button', { name: 'Close', exact: true }).click()
    await directory.waitFor({ state: 'hidden' })
    const empCard = page.locator('article').filter({ hasText: employee.name })
    await empCard.waitFor({ state: 'visible', timeout: 15000 })
    await empCard.getByRole('button', { name: /^Details$/ }).click()
    const empDrawer = page.getByRole('dialog').filter({
      has: page.getByRole('heading', { name: /^Assistant Details$/ }),
    })
    await empDrawer.waitFor({ state: 'visible', timeout: 10000 })
    await empDrawer.getByTestId('assistant-detail-actions-slot').waitFor({ state: 'visible', timeout: 10000 })
    const empSlotBtn = empDrawer.getByTestId(`cloud-slot-publish-employee-${employee.id}`)
    await empSlotBtn.waitFor({ state: 'visible', timeout: 10000 })
    await empSlotBtn.click()
    await empDrawer.getByTestId('cloud-slot-draft-saved').waitFor({ state: 'visible', timeout: 10000 })
    const settingsAfterEmp = await requireAutoOpenedImSettingsOnConnectTab('IM integrations', employee.name)
    const orgAfterEmp = await remote('desktopIm/getCloudOrgConnectionStatus', {})
    assert.equal(orgAfterEmp.draft?.sourceKind, 'employee', 'Employee slot click must persist employee publish draft')
    assert.equal(orgAfterEmp.draft?.sourceId, employee.id)
    assert.equal(orgAfterEmp.draft?.sourceName, employee.name)
    await closeSettings(settingsAfterEmp)
    await empDrawer.getByRole('button', { name: /^Cancel$/ }).click()
    await empDrawer.waitFor({ state: 'hidden', timeout: 10000 })
    await returnToHomeViaSidebar()

    // Entry point 2: Chinese expanded sidebar AI员工 -> Standing team card 详情 -> TeamView header -> publish slot.
    await page.evaluate(() => {
      window.__nativeModules.entries.loader.ctx.get('locale').setLocale('zh')
    })
    await page.waitForFunction(() => window.__nativeModules.entries.loader.ctx.get('locale').getSnapshot().active === 'zh')
    await page.locator('button[aria-haspopup="dialog"]').filter({ hasText: /^设置$/ }).first()
      .waitFor({ state: 'visible', timeout: 10000 })
    const teamNavLabel = await openAssistantsViaSidebar(/^AI员工$/)
    assert.equal(teamNavLabel, 'AI员工')
    const teamCard = page.locator('article').filter({ hasText: team.name })
    await teamCard.waitFor({ state: 'visible', timeout: 15000 })
    await teamCard.getByRole('button', { name: /^详情$/ }).click()
    await page.getByTestId('team-name').waitFor({ state: 'visible', timeout: 10000 })
    assert.equal((await page.getByTestId('team-name').textContent())?.trim(), team.name)
    await page.getByTestId('team-header-actions-slot').waitFor({ state: 'visible', timeout: 10000 })
    const teamSlotBtn = page.getByTestId(`cloud-slot-publish-team-${team.id}`)
    await teamSlotBtn.waitFor({ state: 'visible', timeout: 10000 })
    await teamSlotBtn.click()
    await page.getByTestId('cloud-slot-draft-saved').waitFor({ state: 'visible', timeout: 10000 })
    const settingsAfterTeam = await requireAutoOpenedImSettingsOnConnectTab('IM 接入', team.name)
    const orgAfterTeam = await remote('desktopIm/getCloudOrgConnectionStatus', {})
    assert.equal(orgAfterTeam.draft?.sourceKind, 'standing_team', 'Team slot click must persist standing team publish draft')
    assert.equal(orgAfterTeam.draft?.sourceId, team.id)
    assert.equal(orgAfterTeam.draft?.sourceName, team.name)
    await closeSettings(settingsAfterTeam)
    await page.getByRole('button', { name: /^取消$/ }).first().click()
    await page.getByTestId('team-name').waitFor({ state: 'hidden', timeout: 10000 })
    console.log(
      `READY: cloud publish UI entry points verified (employee slot via "${empNavLabel}" -> Assistant Details -> `
      + `IM integrations -> sourceId=${employee.id}; standing_team slot via "${teamNavLabel}" -> TeamView header -> `
      + `IM 接入 -> sourceId=${team.id})`,
    )
  } finally {
    await page.evaluate(loc => {
      window.__nativeModules.entries.loader.ctx.get('locale').setLocale(loc)
    }, initialLocale)
    await page.waitForFunction(loc => window.__nativeModules.entries.loader.ctx.get('locale').getSnapshot().active === loc, initialLocale)
    await page.evaluate(async ({ teamId, empId }) => {
      const assistants = window.__nativeModules.entries.loader.ctx.remote.assistants
      const curTeam = await assistants.getTeam(teamId)
      if (curTeam.ok && curTeam.value) {
        const delTeam = await assistants.deleteTeam(teamId, curTeam.value.revision)
        if (!delTeam.ok) throw new Error(`assistants.deleteTeam failed: ${delTeam.error.message}`)
      }
      const curEmp = await assistants.getProfile(empId)
      if (curEmp.ok && curEmp.value) {
        const delEmp = await assistants.deleteProfile(empId, curEmp.value.revision)
        if (!delEmp.ok) throw new Error(`assistants.deleteProfile failed: ${delEmp.error.message}`)
      }
    }, { teamId: team.id, empId: employee.id })
    const cleared = await remote('desktopIm/clearCloudPublishDraft', {})
    assert.equal(cleared.draft, null)
  }
  if (await page.getByRole('heading', { level: 1, name: /^(Assistants|AI员工)$/ }).isVisible()) {
    await returnToHomeViaSidebar()
  }

  // Verify live plugin disposal removes settings + BOTH employee/team slots cleanly, and reload restores all three!
  const name = '@deepseek-ai/dsh-experimental-desktop-im'
  assert.equal((await remote('pluginManager/setBundleEnabled', { name, enabled: false })).application, 'applied')
  await waitForSlots(false)
  assert.equal((await remote('pluginManager/setBundleEnabled', { name, enabled: true })).application, 'applied')
  await waitForSlots(true)
  const reopenedSettingsDialog = await open()
  await closeSettings(reopenedSettingsDialog)
  console.log('READY: installed IM settings, cloud v2 inbox/picker, decoupled employee/team publish slots, and live disposal/reload passed')
}
