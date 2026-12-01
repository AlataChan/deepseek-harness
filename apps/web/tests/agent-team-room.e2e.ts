/** Render the canonical recorded Team session through the real Web Host and Client bundle. */
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-experimental-assistant-registry'
import { TeamId } from '@deepseek-ai/dsh-experimental-agent-team'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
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
import { connectFreshWorkspaceZh, newEnglishPage } from './support.ts'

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

  it('keeps all three built-in squads visible with seat portraits, fold state, and Enter room in the composed homepage', async () => {
    const squads = page.getByRole('region', { name: 'Standing squads', exact: true })
    await squads.waitFor({ timeout: 15_000 })
    for (const name of ['Document squad', 'Case squad', 'Comms squad']) {
      expect(await squads.getByRole('button', { name, exact: true }).count()).toBe(1)
    }
    // Cold-state AssistantHeroSelector on conversation.hero.agentTeam.card is retired in Variant B.
    expect(await squads.locator('[data-assistant-selector]').count()).toBe(0)
    // Seat-ordered TeamAvatar portraits match room slot characters 1..4.
    const docCharacters = await squads.locator('[data-squad-roster="document"] img[data-room-character]')
      .evaluateAll(nodes => nodes.map(node => node.getAttribute('data-room-character')))
    expect(docCharacters).toEqual(['curl', 'bob', 'suit', 'glasses'])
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
    // Fold state persists across reload via dsh.agent-team.squads-folded.v1.
    await squads.getByRole('button', { name: 'Collapse squads', exact: true }).click()
    expect(await squads.getAttribute('data-squads-folded')).toBe('true')
    expect(await squads.getByRole('button', { name: 'Document squad', exact: true }).count()).toBe(0)
    await page.reload({ waitUntil: 'load' })
    await squads.waitFor({ timeout: 15_000 })
    expect(await squads.getAttribute('data-squads-folded')).toBe('true')
    await squads.getByRole('button', { name: 'Expand squads', exact: true }).click()
    expect(await squads.getAttribute('data-squads-folded')).toBe('false')
    expect((await scaffold.ctx.agentTeams.listInstitutionSquads()).every(row => row.leadSessionId === undefined)).toBe(true)
    expect(await scaffold.ctx.assistants.listTeams()).toHaveLength(0)
    await squads.getByRole('button', { name: 'Roster seats', exact: true }).first().click()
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
    // Enter room calls Host openInstitutionSquad and enforces workspace authority.
    const enterRoomButton = squads.locator('[data-squad-enter="document"]')
    await enterRoomButton.waitFor()
    await enterRoomButton.click()
    await squads.getByRole('alert').waitFor()
    expect(await squads.getByRole('alert').innerText()).toContain('workspaceId is required')
    await squads.getByRole('button', { name: 'Document squad', exact: true }).click()
    await squads.waitFor({ state: 'hidden' })
    const catalog = await scaffold.ctx.agentTeams.readInstitutionCatalog()
    expect(Object.entries(catalog.taskSquads ?? {})).toEqual([[expect.stringMatching(/^session-/u), 'document']])
    const newLead = Object.keys(catalog.taskSquads ?? {})[0]
    if (newLead === undefined) throw new Error('Homepage did not create a task session')
    expect(newLead).not.toBe(SESSION)
    expect(catalog.leads.document).toBe(SESSION)
    const root = scaffold.ctx.agents.get(SessionId(newLead))
    if (root === undefined) throw new Error('Homepage task session is unavailable')
    expect(root.session.header.cwd).toContain('octopus-institution-task-')
    await expect.poll(() => scaffold.ctx.agentTeams.listMembers(root).filter(member => member.role === 'teammate').length).toBe(4)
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
      expect(await mainTable.locator('[data-room-mascot]').count()).toBe(1)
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

describe('Variant B Home: capability strip, mode pills, gates, and viewport scrolling', () => {
  let screenshotDir: string
  let overlayDir: string
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>

  const pkg = (rel: string): string => fileURLToPath(new URL(`../../../${rel}/package.json`, import.meta.url))

  beforeAll(async () => {
    const customDir = process.env['DSH_S2_EVIDENCE_DIR']
    screenshotDir = customDir
      ? (await mkdir(customDir, { recursive: true }), customDir)
      : await mkdtemp(join(tmpdir(), 'dsh-variant-b-home-'))
    overlayDir = await mkdtemp(join(tmpdir(), 'dsh-variant-b-overlay-'))
    const baseOverlay = await readFile(OVERLAY, 'utf8')
    const commercePatch = await readFile(
      fileURLToPath(new URL('../../../packages/experimental/commerce-mode/cordis.patch.yml', import.meta.url)),
      'utf8',
    )
    const composedOverlay = [
      baseOverlay,
      '- insert:',
      '    - id: desktop-ask-data',
      '      name: \'@deepseek-ai/dsh-experimental-desktop-ask-data\'',
      '    - id: desktop-ask-knowledge',
      '      name: \'@deepseek-ai/dsh-experimental-desktop-ask-knowledge\'',
      '    - id: desktop-media',
      '      name: \'@deepseek-ai/dsh-experimental-desktop-media\'',
      '    - id: desktop-speech-transcribe',
      '      name: \'@deepseek-ai/dsh-experimental-desktop-speech-transcribe\'',
      '    - id: desktop-browser',
      '      name: \'@deepseek-ai/dsh-experimental-desktop-browser\'',
      '    - id: desktop-hero-atmosphere',
      '      name: \'@deepseek-ai/dsh-experimental-desktop-hero-atmosphere\'',
      commercePatch,
    ].join('\n')
    const overlayPath = join(overlayDir, 'variant-b-home.overlay.yml')
    await writeFile(overlayPath, composedOverlay, 'utf8')
    scaffold = await launchWebScaffold({
      extraOverlayPath: overlayPath,
      extraInstallAnchors: [
        ANCHOR,
        pkg('packages/experimental/client-ui-assistants'),
        pkg('packages/experimental/desktop-ask-data'),
        pkg('packages/experimental/desktop-ask-knowledge'),
        pkg('packages/experimental/desktop-media'),
        pkg('packages/experimental/desktop-speech-transcribe'),
        pkg('packages/experimental/desktop-browser'),
        pkg('packages/experimental/commerce-mode'),
        pkg('packages/experimental/desktop-hero-atmosphere'),
      ],
    })
    browser = await chromium.launch()
    const context = await browser.newContext({ locale: 'zh-CN' })
    await context.addInitScript(() => {
      try { window.localStorage.setItem('dsh:locale', 'zh') } catch {}
    })
    page = await context.newPage()
    await page.setViewportSize({ width: 1440, height: 1024 })
    tripwire = watchConsole(page)
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
  }, 180_000)

  afterAll(async () => {
    try { await browser?.close() } finally { await scaffold?.close() }
    if (screenshotDir) console.log(`Variant B Home screenshots: ${screenshotDir}`)
  })

  it('renders belowComposer strip, pins across reload, mode pills, gate suppression, and short/narrow scroll', async () => {
    const strip = page.locator('[data-capability-strip]')
    await strip.waitFor({ timeout: 20_000 })
    const squads = page.getByRole('region', { name: '常设小队', exact: true })
    await squads.waitFor({ timeout: 20_000 })

    // 1. Unbound Hero: headline shows folder guidance, no duplicate cold-state selector or header chips, 4 seeded pinned cards.
    expect(await page.getByText('先选工作文件夹，再提问', { exact: true }).isVisible()).toBe(true)
    expect(await page.locator('[data-assistant-selector]').count()).toBe(0)
    expect(await page.getByRole('button', { name: '专项助手' }).count()).toBe(0)
    expect(await strip.locator('[data-capability-card]').evaluateAll(nodes =>
      nodes.map(node => node.getAttribute('data-capability-card')))).toEqual([
      'desktop-ask-data.data',
      'desktop-ask-knowledge',
      'desktop-media.video',
      'commerce-mode.ngo',
    ])

    // 2. Floating <Menu portal align="end"> opens without shifting 常设小队 layout Y.
    const squadsYBefore = (await squads.boundingBox())?.y
    if (squadsYBefore === undefined) throw new Error('Standing squads not laid out')
    await strip.locator('[data-capability-more]').click()
    await page.locator('[data-capability-menu-row="desktop-browser-entry"]').waitFor()
    const squadsYDuring = (await squads.boundingBox())?.y
    expect(squadsYDuring).toBe(squadsYBefore)

    // 3. 4-card cap + unpin/pin + reload persistence via dsh.hero.capability-pins.v1.
    const browserPin = page.locator('[data-capability-pin="desktop-browser-entry"]')
    expect(await browserPin.isDisabled()).toBe(true)
    await page.locator('[data-capability-pin="desktop-media.video"]').click()
    await expect.poll(() => browserPin.isDisabled()).toBe(false)
    await browserPin.click()
    await page.keyboard.press('Escape')

    await page.reload({ waitUntil: 'load' })
    await strip.waitFor({ timeout: 20_000 })
    expect(await strip.locator('[data-capability-card]').evaluateAll(nodes =>
      nodes.map(node => node.getAttribute('data-capability-card')))).toEqual([
      'desktop-ask-data.data',
      'desktop-ask-knowledge',
      'commerce-mode.ngo',
      'desktop-browser-entry',
    ])

    // 4. Bind a workspace: bound headline + single dock selector (普通对话 | AI员工 | 常设团队) without duplicate summary.
    await connectFreshWorkspaceZh(page, scaffold.workspaceCwd, 'variant-b-home')
    await page.getByText('今天想推进哪项工作？', { exact: true }).waitFor({ timeout: 15_000 })
    const selector = page.locator('[data-assistant-selector]')
    await selector.waitFor({ timeout: 15_000 })
    expect(await selector.count()).toBe(1)
    expect(await selector.getByRole('button', { name: '普通对话', exact: true }).getAttribute('aria-pressed')).toBe('true')
    expect(await selector.getByRole('button', { name: 'AI员工', exact: true }).count()).toBe(1)
    expect(await selector.getByRole('button', { name: '常设团队', exact: true }).count()).toBe(1)
    expect(await selector.getByTestId('selector-current-name').count()).toBe(0)

    // Verify accessible DOM order matches visual top-to-bottom order:
    // heading -> workspace -> 专业能力 -> mode pills (普通对话 | AI员工 | 常设团队) -> composer -> 常设小队,
    // with the composer centered near the vertical midpoint on desktop.
    const layoutMetrics = await page.evaluate(() => {
      const headline = Array.from(document.querySelectorAll('span')).find(el => el.textContent === '今天想推进哪项工作？')
      const workspace = document.querySelector('button[aria-label="选择工作区"]')
      const stripEl = document.querySelector('[data-capability-strip]')
      const selectorEl = document.querySelector('[data-assistant-selector]')
      const composerEl = document.querySelector('[data-composer-card]')
      const squadsEl = document.querySelector('[aria-label="常设小队"]')
      const scroller = document.querySelector('[data-conversation-scroll]')
      if (!headline || !workspace || !stripEl || !selectorEl || !composerEl || !squadsEl || !scroller) return null
      const follows = (a: Element, b: Element) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING)
      const hRect = headline.getBoundingClientRect()
      const wRect = workspace.getBoundingClientRect()
      const stRect = stripEl.getBoundingClientRect()
      const seRect = selectorEl.getBoundingClientRect()
      const cRect = composerEl.getBoundingClientRect()
      const sqRect = squadsEl.getBoundingClientRect()
      const scRect = scroller.getBoundingClientRect()
      return {
        domOrder: [
          follows(headline, workspace),
          follows(workspace, stripEl),
          follows(stripEl, selectorEl),
          follows(selectorEl, composerEl),
          follows(composerEl, squadsEl),
        ],
        visualOrder: [
          hRect.bottom <= wRect.top + 2,
          wRect.bottom <= stRect.top + 2,
          stRect.bottom <= seRect.top + 2,
          seRect.bottom <= cRect.top + 4,
          cRect.bottom <= sqRect.top + 2,
        ],
        composerMidRatio: ((seRect.top + cRect.bottom) / 2 - scRect.top) / scRect.height,
      }
    })
    expect(layoutMetrics?.domOrder).toEqual([true, true, true, true, true])
    expect(layoutMetrics?.visualOrder).toEqual([true, true, true, true, true])
    expect(layoutMetrics?.composerMidRatio).toBeGreaterThan(0.35)
    expect(layoutMetrics?.composerMidRatio).toBeLessThan(0.65)

    // Verify production HeroAtmosphere is active with embedded 1280x720 JPEG poster and honors reduced-motion.
    const atmosphere = page.locator('[data-hero-atmosphere]')
    await atmosphere.waitFor({ timeout: 15_000 })
    expect(await atmosphere.getAttribute('data-visible')).toBe('true')
    const posterInfo = await atmosphere.locator('img').first().evaluate((img: HTMLImageElement) => ({
      isJpegDataUrl: img.src.startsWith('data:image/jpeg;base64,'),
      loaded: img.complete && img.naturalWidth === 1280 && img.naturalHeight === 720,
    }))
    expect(posterInfo).toEqual({ isJpegDataUrl: true, loaded: true })

    await page.screenshot({ path: join(screenshotDir, 'variant-b-home-light.png') })
    await page.evaluate(() => { document.body.setAttribute('data-ds-dark-theme', '') })
    await page.screenshot({ path: join(screenshotDir, 'variant-b-home-dark.png') })
    await page.evaluate(() => { document.body.removeAttribute('data-ds-dark-theme') })

    await page.emulateMedia({ reducedMotion: 'reduce' })
    await expect.poll(() => atmosphere.getAttribute('data-reduced')).toBe('true')
    expect(await atmosphere.locator('video').count()).toBe(0)
    expect(await atmosphere.locator('img').count()).toBe(1)
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await expect.poll(() => atmosphere.getAttribute('data-reduced')).toBe('false')

    // 5. Full-area ask-data gate suppresses both belowComposer strip and 常设小队; cancel restores both.
    await strip.locator('[data-capability-id="desktop-ask-data.data"]').click()
    await page.getByText('选一份要问的数据', { exact: true }).waitFor({ timeout: 15_000 })
    expect(await strip.count()).toBe(0)
    expect(await squads.count()).toBe(0)
    await page.getByRole('button', { name: '取消', exact: true }).click()
    await strip.waitFor({ timeout: 15_000 })
    await squads.waitFor({ timeout: 15_000 })

    // 6. Narrow and short viewport: 4-to-2 grid, zero horizontal overflow, headline reachable at scrollTop 0.
    await page.setViewportSize({ width: 620, height: 540 })
    await page.screenshot({ path: join(screenshotDir, 'variant-b-home-narrow.png') })
    await expect.poll(() => strip.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true)
    const scrollInfo = await page.evaluate(() => {
      const scroller = document.querySelector('[data-conversation-scroll]')
      const headline = Array.from(document.querySelectorAll('span')).find(el => el.textContent === '今天想推进哪项工作？')
      if (!scroller || !headline) return null
      scroller.scrollTop = 0
      const sRect = scroller.getBoundingClientRect()
      const hRect = headline.getBoundingClientRect()
      return { topVisible: hRect.top >= sRect.top - 2, scrollable: scroller.scrollHeight >= scroller.clientHeight }
    })
    expect(scrollInfo).toEqual({ topVisible: true, scrollable: true })
    expect(tripwire.pageErrors).toEqual([])
  }, 180_000)

  it('matches Home squad portraits and active seat count to Team Room for an established customized squad with non-default live order', async () => {
    await page.setViewportSize({ width: 1440, height: 1024 })
    const workspaces = scaffold.ctx.workspaceRegistry.list()
    const targetPath = join(scaffold.workspaceCwd, 'variant-b-home')
    const boundWs = workspaces.find(ws => ws.path === targetPath) ?? workspaces.at(-1)
    if (boundWs === undefined) throw new Error('Expected a connected workspace from Variant B setup')

    // Create a real established document squad Lead in the bound workspace with 3 active teammates
    // in non-catalog order (metric-checker -> reviewer -> archivist) plus a customized avatar on reviewer.
    const { sessionId: docLeadId } = await scaffold.ctx.sessionController.create({ workspaceId: boundWs.id })
    const leadAgent = scaffold.ctx.agents.get(docLeadId)
    if (leadAgent === undefined) throw new Error('Created document squad Lead is unavailable')

    const childMetric = SessionId(`${docLeadId}-metric`)
    const childRev = SessionId(`${docLeadId}-rev`)
    const childArch = SessionId(`${docLeadId}-arch`)
    const liveSeed = [
      { id: childMetric, name: 'metric-checker', description: '指标核对员' },
      { id: childRev, name: 'reviewer', description: '审核员' },
      { id: childArch, name: 'archivist', description: '资料员' },
    ] as const
    leadAgent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '准备项目结项材料' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    for (const member of liveSeed) {
      for (const phase of ['provisioning', 'active'] as const) {
        leadAgent.session.append('team/member', {
          version: 2,
          teamId: TeamId(docLeadId),
          member: {
            id: member.id,
            name: member.name,
            description: member.description,
            provider: 'mock',
            context: 'fresh',
            phase,
          },
        })
      }
    }
    await scaffold.ctx.sessions.flush(leadAgent.session)
    await scaffold.ctx.agentTeams.transactInstitutionCatalog(async file => ({
      next: { ...file, leads: { ...file.leads, document: docLeadId } },
      result: true,
    }))

    // Bind a non-default customized avatar (character:hat) to reviewer via assistant-registry.
    const coordProfile = await scaffold.ctx.assistants.createProfile({
      name: '文书组主控', responsibility: '协调文书组', avatar: 'character:host',
    })
    const revProfile = await scaffold.ctx.assistants.createProfile({
      name: '自定义审核员', responsibility: '审校对外承诺', avatar: 'character:hat',
    })
    const savedTeam = await scaffold.ctx.assistants.createTeam({
      name: '文书组现场', coordinatorProfileId: coordProfile.id,
    })
    const revSeat = await scaffold.ctx.assistants.createSeat({
      teamId: savedTeam.id, profileId: revProfile.id, name: 'reviewer', role: 'teammate', duty: '审校对外承诺',
    })
    await scaffold.ctx.assistants.bindSeatSession(revSeat.id, childRev)

    // Verify Host workspace-scoped projection directly before asserting the rendered Home UI.
    const hostDoc = (await scaffold.ctx.agentTeams.listInstitutionSquads(boundWs.id)).find(row => row.id === 'document')
    expect(hostDoc?.workspaceAllowed).toBe(true)
    expect(hostDoc?.activeRoster?.filter(member => member.role === 'teammate').map(member => [
      member.id,
      member.appearance?.avatar,
    ])).toEqual([
      [childMetric, undefined],
      [childRev, 'character:hat'],
      [childArch, undefined],
    ])
    // Unbound Host query must not leak workspace-scoped activeRoster.
    const unboundHostDoc = (await scaffold.ctx.agentTeams.listInstitutionSquads()).find(row => row.id === 'document')
    expect(unboundHostDoc?.activeRoster).toBeUndefined()

    // Reload bound Home and verify Home card portraits + active count match live order and custom appearance.
    await page.reload({ waitUntil: 'load' })
    const squads = page.getByRole('region', { name: '常设小队', exact: true })
    await squads.waitFor({ timeout: 20_000 })
    const docCard = squads.locator('[data-squad-card="document"]')
    await docCard.waitFor({ timeout: 20_000 })
    await expect.poll(() => docCard.innerText()).toContain('3 个座位')

    const homePortraits = await docCard.locator('[data-squad-roster="document"] img[data-room-character]')
      .evaluateAll(nodes => nodes.map(node => [
        node.getAttribute('data-portrait-member-id'),
        node.getAttribute('data-room-character'),
      ]))
    // Live order + custom avatar: metric-checker (slot 1 -> curl), reviewer (custom -> hat), archivist (slot 3 -> suit).
    expect(homePortraits).toEqual([
      [childMetric, 'curl'],
      [childRev, 'hat'],
      [childArch, 'suit'],
    ])
    // Unstarted squad (case) retains configured preview (4 seats, curl/bob/suit/glasses).
    const caseCard = squads.locator('[data-squad-card="case"]')
    expect(await caseCard.innerText()).toContain('4 个座位')
    expect(await caseCard.locator('[data-squad-roster="case"] img[data-room-character]')
      .evaluateAll(nodes => nodes.map(node => node.getAttribute('data-room-character'))))
      .toEqual(['curl', 'bob', 'suit', 'glasses'])

    // Click 进入现场 -> opens authorized Lead session -> Hero atmosphere fades out, Team Room matches Home 1-to-1.
    await docCard.locator('[data-squad-enter="document"]').click()
    await expect.poll(() => page.locator('[data-hero-atmosphere]').getAttribute('data-visible')).toBe('false')
    await page.locator('[data-team-action]').getByRole('button', { name: /团队协作/ }).click()
    const room = page.locator('[data-team-dock] [data-team-room]')
    await room.waitFor({ timeout: 15_000 })
    const roomTeammates = await room.locator('[data-room-seat][data-role="teammate"] img[data-room-character]')
      .evaluateAll(nodes => nodes.map(node => [
        node.getAttribute('data-portrait-member-id'),
        node.getAttribute('data-room-character'),
      ]))
    expect(roomTeammates).toEqual(homePortraits)
    expect(tripwire.pageErrors).toEqual([])
  }, 180_000)
})
