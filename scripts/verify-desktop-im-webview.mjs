/** Installed IM settings discovery and Client disposal through the production desktop page. */
import assert from 'node:assert/strict'

/** Exercise the installed settings section without opening a platform connection.
 * @param page - Production desktop page connected to the native carrier.
 * @param remote - Installed Host RPC invocation.
 * @returns Completion after settings discovery and live reload.
 */
export async function verifyDesktopImSection(page, remote) {
  const waitForSection = async present => page.waitForFunction(expected => {
    const rows = window.__nativeModules.entries.loader.ctx.get('slots').entries('settings.section')
    return rows.some(row => row.options.id === 'desktop-im') === expected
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
    const cloud = dialog.getByRole('article', { name: /^(团队常驻服务 · 发布到云端常驻服务|Resident team service · Publish to cloud)$/ })
    const bootstrap = cloud.getByLabel(/^(一次性引导密钥|Single-use bootstrap secret)$/)
    await bootstrap.waitFor()
    assert.equal(await bootstrap.getAttribute('type'), 'password')
    assert.equal(await bootstrap.inputValue(), '')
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
  await waitForSection(true)
  const notice = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: /^(Preview Notice|预览.*)$/ }) })
  await notice.waitFor()
  await notice.getByRole('button', { name: /^(Continue|继续)$/ }).click()
  await notice.waitFor({ state: 'hidden' })
  await open()
  assert((await remote('desktopIm/list')).every(row => row.enabled === false))
  await page.screenshot({ path: '/tmp/dsh-im-native-settings.png' })
  await page.keyboard.press('Escape')
  const name = '@deepseek-ai/dsh-experimental-desktop-im'
  assert.equal((await remote('pluginManager/setBundleEnabled', { name, enabled: false })).application, 'applied')
  await waitForSection(false)
  assert.equal((await remote('pluginManager/setBundleEnabled', { name, enabled: true })).application, 'applied')
  await waitForSection(true)
  await open()
  await page.keyboard.press('Escape')
  console.log('READY: installed IM settings discovered, rendered both channel forms and survived live disposal/reload')
}
