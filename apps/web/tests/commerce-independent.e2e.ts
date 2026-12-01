/**
 * Composed browser verification for commerce-mode operating independently when
 * desktop-ask-data is disabled, and yielding cleanly to CapabilityStrip when
 * Ask Data is enabled (including live toggle replacement and return).
 */
import { fileURLToPath } from 'node:url'
import { chromium, type Browser, type Page } from 'playwright'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { launchWebScaffold, watchConsole, type WebScaffold } from './scaffold.ts'

const COMMERCE_DIR = fileURLToPath(new URL('../../../packages/experimental/commerce-mode', import.meta.url))
const ASK_DATA_DIR = fileURLToPath(new URL('../../../packages/experimental/desktop-ask-data', import.meta.url))

async function newChinesePage(browser: Browser): Promise<Page> {
  const context = await browser.newContext({ locale: 'zh-CN' })
  return context.newPage()
}

describe('web e2e: commerce-mode independent Home launcher and Ask Data coexistence', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>

  beforeAll(async () => {
    scaffold = await launchWebScaffold({
      profile: {
        hmr: true,
        packages: [
          { dir: COMMERCE_DIR, enabled: true },
          { dir: ASK_DATA_DIR, enabled: false },
        ],
      },
    })
    browser = await chromium.launch()
    page = await newChinesePage(browser)
    tripwire = watchConsole(page)
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
  }, 120_000)

  afterAll(async () => {
    try { await browser?.close() } finally { await scaffold?.close() }
  })

  it('opens and cancels the real Commerce gate when Ask Data is disabled, then yields to CapabilityStrip on live enable and returns on disable', async () => {
    // 1. Independent mode (Commerce ON, Ask Data OFF): single specialist fallback launcher above composer.
    const fallbackTrigger = page.getByRole('button', { name: '专项助手', exact: true })
    await fallbackTrigger.waitFor({ timeout: 20_000 })
    expect(await page.locator('[data-commerce-specialist-fallback]').count()).toBe(1)
    expect(await page.locator('[data-capability-strip]').count()).toBe(0)
    const fallbackOrder = await page.evaluate(() => {
      const fb = document.querySelector('[data-commerce-specialist-fallback]')
      const card = document.querySelector('[data-composer-card]')
      if (!fb || !card) return null
      return {
        domBefore: Boolean(fb.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING),
        visualAbove: fb.getBoundingClientRect().bottom <= card.getBoundingClientRect().top + 2,
      }
    })
    expect(fallbackOrder).toEqual({ domBefore: true, visualAbove: true })

    await fallbackTrigger.click()
    await page.getByRole('menuitem', { name: '公益项目助手', exact: true }).waitFor({ timeout: 10_000 })
    const commerceRow = page.getByRole('menuitem', { name: '电商助手', exact: true })
    await commerceRow.waitFor({ timeout: 10_000 })
    await commerceRow.click()

    // Real Commerce source gate opens and suppresses the belowComposer fallback; cancel restores it.
    await page.getByText('选一份店铺数据', { exact: true }).waitFor({ timeout: 15_000 })
    expect(await page.locator('[data-commerce-specialist-fallback]').count()).toBe(0)
    await page.getByRole('button', { name: '取消', exact: true }).click()
    await fallbackTrigger.waitFor({ timeout: 15_000 })
    expect(await page.locator('[data-commerce-specialist-fallback]').count()).toBe(1)

    // 2. Live-enable Ask Data: CapabilityStrip shadows the fallback so only one Home launcher surface renders.
    const pluginManager = scaffold.ctx.get('pluginManager') as {
      setBundleEnabled(name: string, enabled: boolean): Promise<{ application: string }>
    }
    const enabled = await pluginManager.setBundleEnabled('@deepseek-ai/dsh-experimental-desktop-ask-data', true)
    expect(enabled.application).toBe('applied')

    const strip = page.locator('[data-capability-strip]')
    await strip.waitFor({ timeout: 20_000 })
    expect(await page.locator('[data-commerce-specialist-fallback]').count()).toBe(0)
    expect(await fallbackTrigger.count()).toBe(0)

    // Open Commerce from CapabilityStrip's More menu and cancel cleanly.
    const more = strip.getByRole('button', { name: '更多能力', exact: true })
    await more.click()
    const stripCommerce = page.getByRole('menuitem', { name: '电商助手', exact: true })
    await stripCommerce.waitFor({ timeout: 10_000 })
    await stripCommerce.click()
    await page.getByText('选一份店铺数据', { exact: true }).waitFor({ timeout: 15_000 })
    await page.getByRole('button', { name: '取消', exact: true }).click()
    await strip.waitFor({ timeout: 15_000 })
    expect(await page.locator('[data-commerce-specialist-fallback]').count()).toBe(0)

    // 3. Live-disable Ask Data: fallback launcher returns cleanly with no duplicate strip.
    const disabled = await pluginManager.setBundleEnabled('@deepseek-ai/dsh-experimental-desktop-ask-data', false)
    expect(disabled.application).toBe('applied')

    await fallbackTrigger.waitFor({ timeout: 20_000 })
    expect(await page.locator('[data-commerce-specialist-fallback]').count()).toBe(1)
    expect(await page.locator('[data-capability-strip]').count()).toBe(0)
    expect(tripwire.pageErrors).toEqual([])
  }, 120_000)
})
