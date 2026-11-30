/** Render the canonical recorded Team session through the real Web Host and Client bundle. */
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-experimental-assistant-registry'
import { SessionId } from '@deepseek-ai/dsh-session'
import { mkdtemp, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser, type Page } from 'playwright'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  assertFixtureInventory, captureStableAria, compareOrRefreshGolden,
  launchWebScaffold, realizeSeedFixture, seedSession, selectedSessionFixture, watchConsole,
  type WebScaffold,
} from './scaffold.ts'
import { newEnglishPage } from './support.ts'

const RECORDING = fileURLToPath(new URL('../../../snapshots/session/team-orchestration', import.meta.url))
const EXPECTED = fileURLToPath(new URL('../../../snapshots/web/team-room', import.meta.url))
const OVERLAY = fileURLToPath(new URL('./agent-team-room.overlay.yml', import.meta.url))
const ANCHOR = fileURLToPath(new URL('../../../packages/experimental/agent-team-profile/package.json', import.meta.url))
const SESSION = 'room-recorded-team'

describe('recorded Team Room', () => {
  let screenshotDir: string
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>

  beforeAll(async () => {
    screenshotDir = await mkdtemp(join(tmpdir(), 'dsh-team-room-qa-'))
    scaffold = await launchWebScaffold({ extraOverlayPath: OVERLAY, extraInstallAnchors: [ANCHOR, fileURLToPath(new URL('../../../packages/experimental/client-ui-assistants/package.json', import.meta.url))] })
    const parent = await selectedSessionFixture(`${RECORDING}/session.jsonl`)
    const parentId = await seedSession(scaffold, await readFile(parent, 'utf8'), SESSION)
    for (const ordinal of [1, 2]) {
      const child = await selectedSessionFixture(`${RECORDING}/session.${ordinal}.jsonl`)
      const text = realizeSeedFixture(scaffold, await readFile(child, 'utf8'), SESSION)
      await seedSession(scaffold, text, `${SESSION}-child-${ordinal + 1}`)
    }
    await scaffold.ctx.sessionController.rename({ sessionId: parentId, title: 'Recorded Team Room' })
    browser = await chromium.launch()
    page = await newEnglishPage(browser)
    await page.setViewportSize({ width: 1440, height: 1024 })
    tripwire = watchConsole(page)
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    const group = page.locator('[role="treeitem"]').first()
    await group.waitFor({ timeout: 15_000 })
    if (await group.getAttribute('aria-expanded') !== 'true') await group.click()
  }, 120_000)

  afterAll(async () => {
    try { await browser?.close() } finally { await scaffold?.close() }
    if (screenshotDir) console.log(`Team Room screenshots: ${screenshotDir}`)
  })

  it('keeps all three built-in squads visible with the saved selector in the composed homepage', async () => {
    const squads = page.getByRole('region', { name: 'Standing squads', exact: true })
    await squads.waitFor({ timeout: 15_000 })
    for (const name of ['Document squad', 'Case squad', 'Comms squad']) {
      expect(await squads.getByRole('button', { name, exact: true }).count()).toBe(1)
    }
    expect(await squads.locator('[data-assistant-selector]').count()).toBe(1)
    await squads.getByRole('button', { name: 'Roster seats', exact: true }).first().click()
    expect(await squads.innerText()).toContain('archivist')
    expect(await squads.innerText()).toContain('metric-checker')
    await compareOrRefreshGolden(`${EXPECTED}/home-ui.expected.md`,
      await captureStableAria(page, 'section[aria-label="Standing squads"]', scaffold.workspaceCwd), scaffold.mode)
    await page.screenshot({ path: join(screenshotDir, 'home-light.png') })
    await page.evaluate(() => { document.body.setAttribute('data-ds-dark-theme', '') })
    await page.screenshot({ path: join(screenshotDir, 'home-dark.png') })
    await page.evaluate(() => { document.body.removeAttribute('data-ds-dark-theme') })
    await page.setViewportSize({ width: 600, height: 800 })
    await page.screenshot({ path: join(screenshotDir, 'home-narrow.png') })
    await expect.poll(() => squads.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true)
    await page.setViewportSize({ width: 1440, height: 1024 })
    expect((await scaffold.ctx.agentTeams.listInstitutionSquads()).every(row => row.leadSessionId === undefined)).toBe(true)
    expect(await scaffold.ctx.assistants.listTeams()).toHaveLength(0)
    const archivistModel = squads.getByRole('combobox', { name: 'Model', exact: true }).first()
    const selectedRoute = await archivistModel.selectOption({ label: 'DeepSeek / DeepSeek-V4-Flash' })
    const [provider, model] = selectedRoute[0]!.split(':')
    await expect.poll(async () => (await scaffold.ctx.agentTeams.readInstitutionCatalog()).seats.document?.archivist)
      .toEqual({ mode: 'fixed', provider, model })
    await page.reload({ waitUntil: 'load' })
    await squads.getByRole('button', { name: 'Roster seats', exact: true }).first().click()
    expect(await archivistModel.inputValue()).toBe(selectedRoute[0])
    await scaffold.ctx.agentTeams.transactInstitutionCatalog(async file => ({
      next: { ...file, leads: { ...file.leads, document: SESSION } }, result: true,
    }))
    await page.reload({ waitUntil: 'load' })
    await squads.getByRole('button', { name: 'Document squad', exact: true }).waitFor()
    await expect.poll(async () => (await scaffold.ctx.agentTeams.listInstitutionSquads()).find(row => row.id === 'document')?.leadSessionId).toBe(SESSION)
    await squads.getByRole('button', { name: 'Document squad', exact: true }).click()
    await expect.poll(async () => {
      const catalogFile = await scaffold.ctx.agentTeams.readInstitutionCatalog()
      return Object.entries(catalogFile.taskSquads ?? {})
    }).toEqual([[expect.stringMatching(/^session-/u), 'document']])
    const catalog = await scaffold.ctx.agentTeams.readInstitutionCatalog()
    const newLead = Object.keys(catalog.taskSquads ?? {})[0]
    if (newLead === undefined) throw new Error('Homepage did not create a task session')
    expect(newLead).not.toBe(SESSION)
    expect(catalog.leads.document).toBe(SESSION)
    const root = scaffold.ctx.agents.get(SessionId(newLead))
    if (root === undefined) throw new Error('Homepage task session is unavailable')
    expect(root.session.header.cwd).toContain('octopus-institution-task-')
    await expect.poll(
      () => scaffold.ctx.agentTeams.listMembers(root).filter(member => member.role === 'teammate').length,
      { timeout: 15_000 },
    ).toBe(4)
    await squads.waitFor({ state: 'hidden' })
    expect(await scaffold.ctx.assistants.listTeams()).toHaveLength(0)
  })

  it('shows recorded members, tasks and exchanges with embedded artwork in both palettes and a narrow dock', async () => {
    await page.locator('[role="treeitem"]').filter({ hasText: 'Recorded Team Room' }).last().click()
    await page.locator('[data-team-action]').getByRole('button', { name: /^Team/ }).click()
    await page.locator('[data-team-room]').waitFor({ timeout: 15_000 })
    const room = page.locator('[data-team-dock] [data-team-room]')
    const seats = room.locator('[data-room-seat]')
    expect(await seats.count()).toBe(3)
    expect(await room.innerText()).toContain('notes-writer')
    expect(await room.innerText()).toContain('summary-writer')
    expect(await room.locator('[data-room-table]').count()).toBe(1)
    expect(await room.locator('[data-edge-kind="message"]').count()).toBe(2)
    expect(await room.locator('animateMotion').count()).toBe(0)
    const dock = page.locator('[data-team-dock]')
    const details = dock.getByRole('complementary', { name: 'Member details' })
    expect(await details.innerText()).toContain('Next:')
    expect(await details.innerText()).toContain('Last actual:')
    const memberRows = dock.getByRole('region', { name: 'Members', exact: true })
    const readArt = (nodes: Element[]): string[] => nodes
      .map(node => `${node.getAttribute('data-portrait-member-id')}=${node.getAttribute('data-room-character')}`)
      .sort()
    const stageArt = await room.locator('img[data-room-character]').evaluateAll(readArt)
    expect(await memberRows.locator('img[data-room-character]').evaluateAll(readArt)).toEqual(stageArt)
    const images = await dock.locator('[data-team-room] img, img[data-room-character]').evaluateAll((nodes: HTMLImageElement[]) => nodes.map(node => ({
      embedded: node.src.startsWith('data:image/webp;base64,'),
      loaded: node.complete && node.naturalWidth > 0,
    })))
    expect(images.every(image => image.embedded && image.loaded)).toBe(true)
    await compareOrRefreshGolden(`${EXPECTED}/ui.expected.md`,
      await captureStableAria(page, '[data-team-dock] section[aria-label="Team room"]', scaffold.workspaceCwd), scaffold.mode)
    const original = await seats.evaluateAll(nodes => nodes.map(node => [node.getAttribute('data-member-id'), node.getAttribute('data-seat-index')]))
    const scene = page.locator('[data-team-dock]').getByRole('combobox', { name: 'Scene', exact: true })
    await scene.selectOption('coastal')
    const scenery = room.locator('[data-room-scenery="main"]')
    const writer = room.getByRole('button', { name: /^notes-writer/ })
    const writerArt = writer.locator('img')
    const horizontalOffset = (element: Element): number => Number.parseFloat(getComputedStyle(element).translate) || 0
    const scale = (element: Element): number => Number.parseFloat(getComputedStyle(element).scale) || 1

    const stageBox = await room.boundingBox()
    if (stageBox === null) throw new Error('Coastal room is outside the viewport')
    await page.mouse.move(stageBox.x + stageBox.width * 0.9, stageBox.y + stageBox.height * 0.35)
    await expect.poll(() => scenery.evaluate(horizontalOffset)).toBeLessThan(-1)
    await expect.poll(() => writerArt.evaluate(horizontalOffset)).toBeGreaterThan(2)
    await page.screenshot({ path: join(screenshotDir, 'coastal-parallax.png') })
    await writer.click()
    expect(await details.innerText()).toContain('notes-writer')
    await expect.poll(() => scenery.evaluate(scale)).toBeGreaterThan(1.06)
    await expect.poll(() => writerArt.evaluate(scale)).toBeGreaterThan(1.06)
    await page.screenshot({ path: join(screenshotDir, 'coastal-focus.png') })
    await writer.click()
    await expect.poll(() => scenery.evaluate(scale)).toBeCloseTo(1.035, 3)

    const motion = dock.getByRole('button', { name: 'Reduce motion', exact: true })
    await motion.click()
    await writer.click()
    expect(await scenery.evaluate(scale)).toBe(1)
    expect(await writerArt.evaluate(horizontalOffset)).toBe(0)
    await dock.getByRole('button', { name: 'Full motion', exact: true }).click()
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await writer.click()
    expect(await scenery.evaluate(scale)).toBe(1)
    expect(await writerArt.evaluate(scale)).toBe(1)
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    for (const theme of ['coastal', 'daylight', 'night']) {
      await scene.selectOption(theme)
      if (theme !== 'coastal') expect(await scenery.evaluate(scale)).toBe(1)
      await expect.poll(() => room.locator('[data-room-table]').first().evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth > 0)).toBe(true)
      await page.evaluate(theme => document.body.toggleAttribute('data-ds-dark-theme', theme === 'night'), theme)
      await page.screenshot({ path: join(screenshotDir, `${theme}.png`) })
      expect(await details.innerText()).toContain('notes-writer')
      expect(await seats.evaluateAll(nodes => nodes.map(node => [node.getAttribute('data-member-id'), node.getAttribute('data-seat-index')]))).toEqual(original)
    }
    await scene.selectOption('coastal')
    await page.evaluate(() => { document.body.removeAttribute('data-ds-dark-theme') })
    await page.setViewportSize({ width: 600, height: 800 })
    await page.screenshot({ path: join(screenshotDir, 'narrow.png') })
    await expect.poll(() => room.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true)
    await room.getByRole('button', { name: /^summary-writer/ }).click()
    expect(await details.innerText()).toContain('summary-writer')
    await expect.poll(() => scenery.evaluate(scale)).toBeGreaterThan(1.06)
    await expect.poll(() => room.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true)
    await page.screenshot({ path: join(screenshotDir, 'narrow-focus.png') })
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  })

  it('opens the shared room from the saved-team collaboration button without starting a task', async () => {
    await page.setViewportSize({ width: 1440, height: 1024 })
    await page.locator('[data-team-dock]').getByRole('button', { name: 'Close', exact: true }).click()
    const coordinator = await scaffold.ctx.assistants.createProfile({ name: 'Room coordinator', responsibility: 'Coordinate the recorded team', avatar: 'character:host' })
    const saved = await scaffold.ctx.assistants.createTeam({ name: 'Recorded standing team', coordinatorProfileId: coordinator.id, leadSessionId: SessionId(SESSION) })
    const coordinatorSeat = await scaffold.ctx.assistants.createSeat({
      teamId: saved.id, profileId: coordinator.id, name: 'coordinator', role: 'coordinator', duty: 'Coordinate the recorded team',
    })
    await scaffold.ctx.assistants.bindSeatSession(coordinatorSeat.id, SessionId(SESSION))
    for (const [index, name] of ['notes-writer', 'summary-writer'].entries()) {
      const profile = await scaffold.ctx.assistants.createProfile({ name, responsibility: name, avatar: index === 0 ? 'character:hat' : 'character:glasses' })
      const seat = await scaffold.ctx.assistants.createSeat({ teamId: saved.id, profileId: profile.id, name, role: 'teammate', duty: name })
      await scaffold.ctx.assistants.bindSeatSession(seat.id, SessionId(`${SESSION}-child-${index + 2}`))
    }
    await page.getByRole('navigation', { name: 'Global panels' }).getByRole('button', { name: 'Assistants', exact: true }).click()
    const team = page.locator('article').filter({ hasText: 'Recorded standing team' })
    const badge = team.locator('[data-team-badge="orbit"] img')
    const faces = (images: Element[]): (string | null)[] => images.map(img => img.getAttribute('data-badge-face'))
    await expect.poll(() => badge.evaluateAll((images: HTMLImageElement[]) =>
      images.length === 5 && images.every(img => img.complete && img.naturalWidth > 0 && img.src.startsWith('data:image/webp;base64,')))).toBe(true)
    const badgeFaces = await badge.evaluateAll(faces)
    await page.screenshot({ path: join(screenshotDir, 'team-badge.png') })
    await team.getByRole('button', { name: 'Details', exact: true }).click()
    await page.getByTestId('open-dock-button').click()
    const panel = page.getByTestId('standing-team-dock')
    await expect.poll(() => page.getByRole('dialog').evaluate(node => Number(getComputedStyle(node).opacity))).toBe(1)
    await expect.poll(() => panel.locator('[data-room-seat]').count()).toBe(3)
    await expect.poll(() => panel.locator('[aria-busy="true"]').count()).toBe(0)
    expect(await panel.locator('[data-team-room]').innerText()).toContain('notes-writer')
    expect(await panel.locator('[data-team-room]').innerText()).toContain('summary-writer')
    expect(await panel.getByRole('button', { name: 'Reduce motion', exact: true }).count()).toBe(1)
    expect(await panel.locator('[data-team-badge="orbit"] img').evaluateAll(faces)).toEqual(badgeFaces)
    await compareOrRefreshGolden(`${EXPECTED}/standing-ui.expected.md`,
      await captureStableAria(page, '[data-testid="standing-team-dock"]', scaffold.workspaceCwd), scaffold.mode)
    await panel.locator('details > summary').click()
    const savedMember = panel.locator('[data-testid^="standing-member-"]').filter({ hasText: 'notes-writer' })
    const savedSeat = panel.locator('[data-team-room]').getByRole('button', { name: /^notes-writer/ })
    expect(await savedSeat.locator('img').getAttribute('data-room-character')).toBe('hat')
    expect(await savedMember.locator('img').getAttribute('data-room-character')).toBe(
      await savedSeat.locator('img').getAttribute('data-room-character'),
    )
    await page.screenshot({ path: join(screenshotDir, 'standing-light.png') })
    await page.evaluate(() => { document.body.setAttribute('data-ds-dark-theme', '') })
    await page.screenshot({ path: join(screenshotDir, 'standing-dark.png') })
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
    await assertFixtureInventory(EXPECTED, ['ui.expected.md', 'standing-ui.expected.md', 'home-ui.expected.md'])
  })


  it('shows newly configured roles before any runtime session exists', async () => {
    const coordinator = await scaffold.ctx.assistants.createProfile({ name: 'Planning coordinator', responsibility: 'Plan the event', avatar: 'character:host' })
    const planned = await scaffold.ctx.assistants.createTeam({ name: 'Unstarted planning team', coordinatorProfileId: coordinator.id })
    const plannedNames = ['budget-checker', 'venue-checker', 'writer', 'reviewer', 'coordinator-support']
    const plannedCharacters = ['curl', 'bob', 'suit', 'glasses', 'hat']
    for (const [index, name] of plannedNames.entries()) {
      const profile = await scaffold.ctx.assistants.createProfile({ name, responsibility: name, avatar: `character:${plannedCharacters[index]}` })
      await scaffold.ctx.assistants.createSeat({ teamId: planned.id, profileId: profile.id, name, role: 'teammate', duty: name })
    }
    await page.evaluate(() => { document.body.removeAttribute('data-ds-dark-theme') })
    await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click()
    await page.getByRole('button', { name: 'Cancel', exact: true }).click()
    // Reopen the directory so the new public catalog records are fetched.
    await page.getByRole('navigation', { name: 'Global panels' }).getByRole('button', { name: 'Plugins', exact: true }).click()
    await page.getByRole('navigation', { name: 'Global panels' }).getByRole('button', { name: 'Assistants', exact: true }).click()
    const plannedCard = page.locator('article').filter({ hasText: 'Unstarted planning team' })
    await plannedCard.waitFor()
    const badges = async (teamName: string): Promise<(string | null)[]> => await page.locator('article').filter({ hasText: teamName })
      .locator('[data-team-badge="orbit"] img').evaluateAll(images => images.map(image => image.getAttribute('data-badge-face')))
    const plannedBadge = await badges('Unstarted planning team')
    expect(new Set(plannedBadge).size).toBe(5)
    expect(new Set(await badges('Recorded standing team')).size).toBe(5)
    await page.screenshot({ path: join(screenshotDir, 'team-badge-groups.png') })
    await plannedCard.getByRole('button', { name: 'Details', exact: true }).click()
    await page.getByTestId('open-dock-button').click()
    const panel = page.getByTestId('standing-team-dock')
    expect(await panel.locator('[data-room-seat]').count()).toBe(6)
    expect(await panel.locator('[data-status="unprovisioned"]').count()).toBe(6)
    const stage = panel.locator('[data-team-room] img[data-room-character]')
    const roster = panel.locator('details li img[data-room-character]')
    const readCharacters = (nodes: Element[]) => nodes.map(node => node.getAttribute('data-room-character'))
    const characters = ['host', ...plannedCharacters]
    expect(await stage.evaluateAll(readCharacters)).toEqual(characters)
    await panel.locator('details > summary').click()
    expect(await roster.evaluateAll(readCharacters)).toEqual(characters)
    const scene = panel.getByRole('combobox', { name: 'Scene', exact: true })
    const inward = stage.and(panel.locator('[data-room-pose="roundtable"]'))
    const mainTable = panel.locator('[data-room-scenery="main"]').locator('..')
    for (const theme of ['coastal', 'daylight', 'night']) {
      await scene.selectOption(theme)
      expect(await inward.evaluateAll(readCharacters)).toEqual(['curl', 'bob', 'suit', 'glasses'])
      expect(await stage.and(panel.locator('[data-room-pose="coordinator"]')).count()).toBe(1)
      await expect.poll(() => stage.or(mainTable.locator('img')).evaluateAll((nodes: HTMLImageElement[]) =>
        nodes.every(node => node.complete && node.naturalWidth > 0))).toBe(true)
      await mainTable.screenshot({ path: join(screenshotDir, `main-table-${theme}.png`) })
    }
    await scene.selectOption('coastal')
    const tableBox = await mainTable.boundingBox()
    if (tableBox === null) throw new Error('Main table is outside the viewport')
    await page.mouse.move(tableBox.x + tableBox.width * 0.9, tableBox.y + tableBox.height * 0.35)
    const offsetOf = (character: string): Promise<number> => stage
      .and(panel.locator(`[data-room-character="${character}"]`))
      .evaluate(element => Number.parseFloat(getComputedStyle(element).translate) || 0)
    await expect.poll(async () => (await offsetOf('suit')) - (await offsetOf('curl'))).toBeGreaterThan(2.5)
    expect(await offsetOf('hat')).toBe(0)
    expect(await panel.locator('[data-status="running"]').count()).toBe(0)
    expect(await panel.locator('animateMotion').count()).toBe(0)
    expect(await panel.innerText()).toContain('budget-checker')
    expect(await panel.innerText()).toContain('venue-checker')
    await expect.poll(() => page.getByRole('dialog').evaluate(node => Number(getComputedStyle(node).opacity))).toBe(1)
    await page.screenshot({ path: join(screenshotDir, 'standing-planned.png') })
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  })

  it('shows a real claim, completion and handoff with the pointer outside the room', async () => {
    await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click()
    await page.getByRole('button', { name: 'Cancel', exact: true }).click()
    await page.locator('[role="treeitem"]').filter({ hasText: 'Recorded Team Room' }).last().click()
    await page.locator('[data-team-action]').getByRole('button', { name: /^Team/ }).click()
    const dock = page.locator('[data-team-dock]')
    const room = dock.locator('[data-team-room]')
    await room.waitFor()
    await dock.getByRole('combobox', { name: 'Scene', exact: true }).selectOption('coastal')
    await page.mouse.move(10, 10)
    const agent = scaffold.ctx.agents.get(SessionId(SESSION))
    if (agent === undefined) throw new Error('Recorded Team lead was not restored by the dock')
    const lead = room.locator('[data-role="lead"]')
    expect(await lead.locator('[data-room-recent]').count()).toBe(0)
    const previouslyBound = room.getByRole('button', { name: /^notes-writer/ }).locator('img')
    await expect.poll(() => previouslyBound.getAttribute('data-room-character')).toBe('hat')
    const task = await scaffold.ctx.agentTeams.createTask(agent, { subject: 'Room activity sample', description: 'Review the notes' })
    const claimed = await scaffold.ctx.agentTeams.updateTask(agent, { taskId: task.id, expectedRevision: task.revision, action: 'claim' })
    await lead.locator('[data-room-activity="working"]').waitFor()
    const stageY = (await room.boundingBox())?.y
    await page.screenshot({ path: join(screenshotDir, 'coastal-working.png') })
    await scaffold.ctx.agentTeams.updateTask(agent, { taskId: task.id, expectedRevision: claimed.revision, action: 'complete' })
    await lead.locator('[data-room-activity="completed"][data-room-recent]').waitFor()
    expect((await room.boundingBox())?.y).toBe(stageY)
    await page.screenshot({ path: join(screenshotDir, 'coastal-completed.png') })
    await scaffold.ctx.agentTeams.sendMessage(agent, {
      target: 'notes-writer', content: [{ type: 'text', text: 'The room activity sample is complete.' }],
      signal: new AbortController().signal,
    })
    await room.locator('animateMotion').waitFor({ state: 'attached' })
    await page.screenshot({ path: join(screenshotDir, 'coastal-handoff.png') })
    expect(tripwire.pageErrors).toEqual([])
  })
})
