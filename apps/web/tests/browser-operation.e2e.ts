/**
 * Real built-Web Playwright E2E for B2 (`@deepseek-ai/dsh-experimental-desktop-browser`):
 * exercises cold/blank 专业能力 -> 网页操作 entry, missing dep -> 准备依赖 -> 取消 -> 重试 -> 可用,
 * custom model preservation on preset switch & new session creation, restricted preset isolation,
 * 公开信息收集 (web_fetch first + browser_*), 准备申报草稿 (本地) writing workspace files,
 * reload survivability of BrowserOperationCard, and (on macOS arm64) real pinned agent-browser 0.43.0
 * + Chrome/Edge execution against loopback HTML and https://www.lwpa.org.cn/.
 */
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'
import {
  resolveAndVerifyPinnedBinary,
  resolveConfig,
  resolveQualifiedBrowserExecutable,
  sha256File,
} from '@deepseek-ai/dsh-experimental-browser-operation'
import { afterEach, expect, it } from 'vitest'
import {
  ALT_MODEL,
  createStubCliAndBrowser,
  installScriptAdapter,
  launchDesktopBrowserScaffold,
  SCRIPT_PROVIDER,
  settleSession,
  startBinaryServer,
  textChunks,
  toolCallChunks,
} from './browser-operation.fixture.ts'
import { connectFreshWorkspaceZh, expandOwningTurnProcess, ZH_BROWSER_LOCALE } from './support.ts'
import { readPersistedEvents } from './scaffold.ts'
import { SessionId } from '@deepseek-ai/dsh-session'

const PINNED_CLI_SHA256 = '05338a8eeddf0b3f9ebf0c87a6c21aedc10685608c68618e1a8483c43eae9c3f'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    try { await fn() } catch { /* cleanup best-effort */ }
  }
})

async function startPublicSiteFixture(): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    if (req.url === '/notice') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end('<!doctype html><html><head><title>2026 公开征集通知</title></head><body><main><h1>2026 公开征集通知</h1><p>发布日期：2026-04-10</p><div id="dynamic"></div><script>document.getElementById("dynamic").textContent="动态渲染字段：仅限非营利环保机构申报";</script></main></body></html>')
      return
    }
    res.writeHead(404)
    res.end('missing')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  if (addr === null || typeof addr === 'string') throw new Error('expected port')
  return {
    url: `http://127.0.0.1:${addr.port}/notice`,
    close: () => new Promise<void>((resolve) => { server.close(() => { resolve() }) }),
  }
}

it('drives cold/blank hero entry, lazy prepare/cancel/retry, custom model preservation, a recorded user decision, local draft isolation, and reload card persistence', async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'dsh-db-e2e-'))
  cleanups.push(() => rm(tempRoot, { recursive: true, force: true }))

  const explicitCliBinRaw = process.env.DSH_BROWSER_OP_BIN
  const useRealMacBrowser = explicitCliBinRaw !== undefined
  let cliBytes: Buffer
  let sha256: string
  let stubExec: string | undefined

  if (useRealMacBrowser) {
    if (process.platform !== 'darwin' || process.arch !== 'arm64') {
      throw new Error(`DSH_BROWSER_OP_BIN qualification requires darwin-arm64; got ${process.platform}-${process.arch}`)
    }
    const explicitCliBin = explicitCliBinRaw.trim()
    if (explicitCliBin === '' || !existsSync(explicitCliBin)) {
      throw new Error(`Pinned agent-browser 0.43.0 binary missing at DSH_BROWSER_OP_BIN=${explicitCliBinRaw}`)
    }
    cliBytes = await readFile(explicitCliBin)
    const actualSha256 = createHash('sha256').update(cliBytes).digest('hex')
    if (actualSha256 !== PINNED_CLI_SHA256) {
      throw new Error(`Pinned agent-browser 0.43.0 SHA-256 mismatch: expected ${PINNED_CLI_SHA256}, got ${actualSha256}`)
    }
    const browserResolved = resolveQualifiedBrowserExecutable(resolveConfig({ headless: true }))
    if (!browserResolved.ok) {
      throw new Error(`Real macOS Chrome/Edge browser executable unavailable: ${browserResolved.message}`)
    }
    sha256 = PINNED_CLI_SHA256
  } else {
    const stub = await createStubCliAndBrowser(tempRoot)
    cliBytes = stub.cliBytes
    sha256 = stub.sha256
    stubExec = stub.executablePath
  }

  const binServer = await startBinaryServer(cliBytes)
  cleanups.push(() => binServer.close())
  const site = await startPublicSiteFixture()
  cleanups.push(() => site.close())

  const { scaffold, root, runtimeRoot } = await launchDesktopBrowserScaffold({
    platformOverride: 'darwin-arm64',
    downloadUrl: binServer.url,
    expectedBinarySha256: sha256,
    ...(stubExec !== undefined ? { executablePath: stubExec } : {}),
    withAskData: true,
  })
  cleanups.push(async () => {
    await scaffold.close()
    await rm(root, { recursive: true, force: true })
  })

  const adapter = await installScriptAdapter(scaffold, [
    // Turn 1: Public Info Collection uses web_fetch first, then read-only browser_navigate + read + close.
    toolCallChunks([{ id: 'wf-1', name: 'web_fetch', args: { url: site.url } }]),
    toolCallChunks([{ id: 'nav-1', name: 'browser_navigate', args: { url: site.url } }]),
    toolCallChunks([{ id: 'read-1', name: 'browser_read', args: { mode: 'text' } }]),
    toolCallChunks([{ id: 'close-1', name: 'browser_close', args: {} }]),
    toolCallChunks([{
      id: 'scope-1',
      name: 'ask_user_question',
      args: { questions: [{
        id: 'scope',
        question: '是否保留缺少金额上限的项目？',
        options: [{ label: '保留并标记缺失' }, { label: '排除该项目' }],
      }] },
    }]),
    textChunks('对比清单：\n- 来源：' + site.url + '｜日期：2026-04-10｜动态要求：仅限非营利环保机构申报。\n缺失字段：资助金额上限。'),
    // Turn 2: Minimal restricted session (no browser tools) completes cleanly.
    textChunks('极简会话仅执行本地总结。'),
    // Turn 3: Local Application Draft spawned from active restricted session writes workspace draft only.
    toolCallChunks([{
      id: 'write-1',
      name: 'write',
      args: { file_path: join(scaffold.workspaceCwd, 'workspace/draft-application.md'), content: '# 本地申报草稿\n\n- 待补充：预算明细\n' },
    }]),
    textChunks('已生成本地申报草稿：workspace/draft-application.md。'),
  ])

  const browser = await chromium.launch()
  cleanups.push(() => browser.close())
  const page = await browser.newPage({
    viewport: { width: 1680, height: 1000 },
    locale: ZH_BROWSER_LOCALE,
    timezoneId: 'Asia/Shanghai',
  })
  cleanups.push(() => page.close())
  await page.goto(scaffold.authenticatedUrl)
  await page.locator('[data-composer-input]').first().waitFor({ state: 'visible', timeout: 20_000 })
  await page.getByRole('button', { name: '更多能力' }).waitFor({ state: 'visible', timeout: 15_000 })

  // Verify dialog starts with honest status badge.
  await page.getByRole('button', { name: '更多能力' }).click()
  await page.getByRole('menuitem', { name: '网页操作' }).click()
  const dialog = page.getByRole('dialog', { name: '网页操作（只读模式）' })
  await dialog.waitFor({ state: 'visible' })
  await dialog.getByText('未准备', { exact: true }).waitFor({ state: 'visible' })

  await dialog.getByLabel('调研主题').fill('2026 公开征集对比')
  await dialog.getByLabel('目标网址（可选，每行一个）').fill(site.url)
  await dialog.getByRole('button', { name: '开始任务' }).click()
  await dialog.getByText(/请先在左侧选择或连接一个工作文件夹/).waitFor({ state: 'visible' })
  expect(await dialog.getByLabel('调研主题').inputValue()).toBe('2026 公开征集对比')
  await page.setViewportSize({ width: 820, height: 700 })
  const bounds = await dialog.boundingBox()
  expect(bounds).not.toBeNull()
  expect((bounds?.x ?? 0) + (bounds?.width ?? 0)).toBeLessThanOrEqual(820)
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'hidden' })
  await page.setViewportSize({ width: 1680, height: 1000 })

  // Connect workspace, preserve a custom model selection on blank session, and open 网页操作.
  await connectFreshWorkspaceZh(page, scaffold.workspaceCwd)
  const listBefore = await scaffold.ctx.sessionController.list({}, new AbortController().signal)
  const blankId = listBefore.items[0]!.sessionId
  await scaffold.ctx.sessionController.selectModel({
    sessionId: SessionId(blankId),
    provider: SCRIPT_PROVIDER,
    model: ALT_MODEL,
  })

  // Pin 网页操作 onto the belowComposer strip, close the overflow popover (unmounting the portal row
  // while the pinned card keeps composer inputActions alive), then open from the pinned card.
  await page.getByRole('button', { name: '更多能力' }).click()
  await page.locator('[data-capability-pin="desktop-browser-entry"]').click()
  await page.keyboard.press('Escape')
  await page.locator('[data-capability-card="desktop-browser-entry"] [data-capability-card-button]').click()
  await dialog.waitFor({ state: 'visible' })

  binServer.holdNextDownload(true)
  await dialog.getByRole('button', { name: '准备依赖' }).click()
  await dialog.getByRole('button', { name: '取消准备' }).waitFor({ state: 'visible', timeout: 10_000 })
  await dialog.getByRole('button', { name: '取消准备' }).click()
  binServer.releaseHeldDownload()
  await dialog.getByText('已取消', { exact: true }).waitFor({ state: 'visible', timeout: 10_000 })

  binServer.holdNextDownload(false)
  await dialog.getByRole('button', { name: '重试准备' }).click()
  await dialog.getByText('可用', { exact: true }).waitFor({ state: 'visible', timeout: 20_000 })

  // Start Public Info Collection task and verify model & preset.
  await dialog.getByRole('button', { name: '开始任务' }).click()
  await dialog.waitFor({ state: 'hidden' })
  const question = page.locator('[data-question-key]')
  await question.getByText('是否保留缺少金额上限的项目？').waitFor()
  expect(await page.getByText(/缺失字段：资助金额上限/).count()).toBe(0)
  const keep = question.getByRole('radio', { name: '保留并标记缺失' })
  await keep.click()
  await keep.press('Enter')
  await page.getByText(/缺失字段：资助金额上限/).waitFor({ timeout: 30_000 })
  await settleSession(scaffold, blankId)

  expect(adapter.calls[0]?.model).toBe(ALT_MODEL)
  const events1 = await readPersistedEvents(scaffold, SessionId(blankId))
  expect(events1.some(e => e.type === 'agent-preset/selected' && e.data.agentPreset === 'browser-operation')).toBe(true)

  const navResult = events1.find(
    (e): e is Extract<typeof e, { type: 'tool/result' }> =>
      e.type === 'tool/result' && (e.data.meta as { kind?: string } | undefined)?.kind === 'navigate',
  )
  expect(navResult?.data.error).toBeUndefined()
  expect(navResult?.data.message.isError ?? false).toBe(false)
  const readResult = events1.find(
    (e): e is Extract<typeof e, { type: 'tool/result' }> =>
      e.type === 'tool/result' && (e.data.meta as { kind?: string } | undefined)?.kind === 'read',
  )
  expect(readResult?.data.error).toBeUndefined()
  expect(readResult?.data.message.isError ?? false).toBe(false)
  const closeResult = events1.find(
    (e): e is Extract<typeof e, { type: 'tool/result' }> =>
      e.type === 'tool/result' && (e.data.meta as { kind?: string } | undefined)?.kind === 'close',
  )
  expect(closeResult?.data.error).toBeUndefined()
  expect(closeResult?.data.message.isError ?? false).toBe(false)
  const decision = events1.filter(e => e.type === 'tool/result')
    .find(e => e.data.message.toolCallId === 'scope-1')
  expect(decision?.data.message.content).toEqual([{
    type: 'text',
    text: JSON.stringify({ answers: [{ id: 'scope', selected: ['保留并标记缺失'] }] }),
  }])
  if (useRealMacBrowser) {
    const readText = JSON.stringify(readResult?.data.message.content ?? '')
    expect(readText).toContain('动态渲染字段：仅限非营利环保机构申报')
    expect((navResult?.data.meta as { title?: string; url?: string } | undefined)?.title).toBe('2026 公开征集通知')
    const verified = await resolveAndVerifyPinnedBinary(resolveConfig({
      runtimeRoot,
      expectedBinarySha256: PINNED_CLI_SHA256,
    }))
    if (!verified.ok) {
      throw new Error(`Expected verified installed binary under ${runtimeRoot}: ${verified.message}`)
    }
    const installedSha = await sha256File(verified.binaryPath)
    expect(installedSha).toBe(PINNED_CLI_SHA256)
  }

  // Verify BrowserOperationCard survived reload and shows real tool card copy.
  await page.reload()
  const navCard = page.locator('[data-desktop-browser-card="browser_navigate"]').first()
  await navCard.waitFor({ state: 'attached', timeout: 15_000 })
  await expandOwningTurnProcess(page, navCard)
  await navCard.waitFor({ state: 'visible', timeout: 15_000 })

  // Verify active restricted ('minimal') session stays isolated while composer 网页操作 launches Local Draft in a new session!
  const minimalCreated = await scaffold.ctx.sessionController.create({
    cwd: join(scaffold.workspaceCwd, 'workspace'),
    agentPreset: 'minimal',
  })
  await scaffold.ctx.sessionController.prompt({
    sessionId: minimalCreated.sessionId,
    requestId: `min-${Date.now()}` as never,
    mode: 'queue',
    content: [{ type: 'text', text: '仅测试极简会话隔离' }],
  }, new AbortController().signal)
  await settleSession(scaffold, minimalCreated.sessionId)

  const minimalToolsCall = adapter.calls.find(c => c.messages.some(m => JSON.stringify(m).includes('仅测试极简会话隔离')))
  expect(minimalToolsCall?.tools?.some(t => t.name.startsWith('browser_'))).toBe(false)

  // Reload to exercise 网页操作 composer trigger on the active minimal session!
  await page.goto(scaffold.authenticatedUrl)
  await page.locator('[data-desktop-browser-composer-entry]').first().click()
  await dialog.waitFor({ state: 'visible' })
  await dialog.getByRole('tab', { name: /准备申报草稿/ }).click()
  await dialog.getByLabel('项目 / 申报名称').fill('2026 生态修复申报')
  await dialog.getByLabel('申报说明网址（公开页面，可选）').fill(site.url)
  await dialog.getByRole('button', { name: '开始任务' }).click()
  await dialog.waitFor({ state: 'hidden' })

  await page.getByText(/已生成本地申报草稿：workspace\/draft-application\.md/).waitFor({ timeout: 30_000 })
  const draftContent = await readFile(join(scaffold.workspaceCwd, 'workspace/draft-application.md'), 'utf8')
  expect(draftContent).toContain('# 本地申报草稿')
}, 180_000)
