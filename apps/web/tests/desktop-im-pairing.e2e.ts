/**
 * Keyless WebKit browser verification for Settings → IM default guided pairing flow,
 * manual fallback toggle, resident service boundary notice, and localized feedback.
 */
import { fileURLToPath } from 'node:url'
import { webkit, type Browser, type Page } from 'playwright'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { launchWebScaffold, watchConsole, type WebScaffold } from './scaffold.ts'

const DESKTOP_IM_DIR = fileURLToPath(
  new URL('../../../packages/experimental/desktop-im', import.meta.url),
)

describe('web e2e (WebKit): desktop-im guided pairing default path and manual fallback', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>

  beforeAll(async () => {
    scaffold = await launchWebScaffold({
      profile: {
        hmr: false,
        packages: [
          { dir: DESKTOP_IM_DIR, enabled: true },
        ],
      },
    })
    browser = await webkit.launch()
    const context = await browser.newContext({ locale: 'zh-CN' })
    page = await context.newPage()
    tripwire = watchConsole(page)
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
  }, 120_000)

  afterAll(async () => {
    try { await browser?.close() } finally { await scaffold?.close() }
  })

  it('renders both guided pairing forms by default, keeps 企业编号 in manual fallback, and surfaces localized feedback in WebKit', async () => {
    await page.getByRole('button', { name: /^(Settings|设置)$/ }).first().click()
    const dialog = page.getByRole('dialog').filter({
      has: page.getByRole('button', { name: /^(IM 接入|IM integrations)$/ }),
    })
    await dialog.waitFor({ timeout: 20_000 })
    await dialog.getByRole('button', { name: /^(IM 接入|IM integrations)$/ }).click()

    await dialog.getByRole('heading', { name: '飞书' }).waitFor({ timeout: 15_000 })
    await dialog.getByRole('heading', { name: '钉钉' }).waitFor({ timeout: 15_000 })

    // Default first-time path: Feishu shows one-scan QR onboarding with legacy 120-bit pairing collapsed in <details>;
    // DingTalk shows Guided pairing directly.
    const feishuCard = dialog.locator('article').filter({ has: page.getByRole('heading', { name: '飞书' }) })
    expect(await dialog.locator('input[type=password]').count()).toBe(2)
    expect(await dialog.getByRole('button', { name: '选择工作目录' }).count()).toBe(2)
    expect(await feishuCard.getByRole('button', { name: '飞书扫码一键创建并连接' }).count()).toBe(1)
    expect(await dialog.getByRole('button', { name: '生成配对码' }).count()).toBe(1)
    const legacyDisclosure = feishuCard.locator('details')
    expect(await legacyDisclosure.count()).toBe(1)
    expect(await legacyDisclosure.getAttribute('open')).toBeNull()
    await legacyDisclosure.locator('summary').click()
    expect(await dialog.getByRole('button', { name: '生成配对码' }).count()).toBe(2)
    expect(await dialog.getByLabel('可选：预期私聊 ID').count()).toBe(2)
    await legacyDisclosure.locator('summary').click()

    // Resident service boundary guidance is visible; Feishu 企业编号 helper stays inside Manual setup.
    const defaultText = await dialog.textContent()
    expect(defaultText).toContain('在这台电脑')
    expect(defaultText).toContain('随机发给其中一个在线客户端')
    expect(defaultText).not.toContain('企业编号')

    // Expand Manual setup / Advanced settings on both forms and verify exact localized hints + aria-describedby associations.
    const manualButtons = dialog.getByRole('button', { name: '手动配置 / 高级设置' })
    expect(await manualButtons.count()).toBe(2)
    await manualButtons.nth(0).click()
    await manualButtons.nth(1).click()

    const expandedText = await dialog.textContent()
    expect(expandedText).toContain('header.tenant_key')
    expect(expandedText).toContain('企业编号')
    expect(expandedText).toContain('事件日志检索')
    expect(expandedText).toContain('message.chat_id')
    expect(expandedText).toContain('sender.sender_id.open_id')
    expect(expandedText).toContain('senderCorpId')
    expect(expandedText).toContain('chatbotCorpId')
    expect(expandedText).toContain('conversationId')
    expect(expandedText).toContain('senderId')
    expect(expandedText).toContain('senderStaffId')

    // Verify every required manual field and test button has a non-empty, unique aria-describedby target in the live DOM.
    const describedSummary = await dialog.evaluate((root) => {
      const ids: string[] = []
      let emptyTargets = 0
      for (const el of root.querySelectorAll('[aria-describedby]')) {
        const ref = el.getAttribute('aria-describedby')
        if (!ref) continue
        ids.push(ref)
        const target = document.getElementById(ref)
        if (!target || !target.textContent?.trim()) emptyTargets += 1
      }
      return { total: ids.length, unique: new Set(ids).size, emptyTargets }
    })
    expect(describedSummary.total).toBeGreaterThanOrEqual(20)
    expect(describedSummary.unique).toBe(describedSummary.total)
    expect(describedSummary.emptyTargets).toBe(0)

    // Verify credential gating: Generate pairing code stays disabled until App ID + App Secret are filled (zero sockets opened).
    const generateBtn = feishuCard.getByRole('button', { name: '生成配对码' })
    expect(await generateBtn.isDisabled()).toBe(true)
    await feishuCard.getByLabel('App ID', { exact: true }).fill('cli_webkit_test')
    await feishuCard.getByLabel('App Secret', { exact: true }).fill('')
    expect(await generateBtn.isDisabled()).toBe(true)
    await feishuCard.getByLabel('App Secret', { exact: true }).fill('sec_webkit_test')
    expect(await generateBtn.isDisabled()).toBe(false)

    // Collapse manual fallback again and verify 企业编号 disappears from the default guided surface.
    await feishuCard.getByRole('button', { name: '手动配置 / 高级设置' }).click()
    expect(await feishuCard.textContent()).not.toContain('企业编号')

    expect(tripwire.warnings).toEqual([])
    expect(tripwire.pageErrors).toEqual([])
  })
})
