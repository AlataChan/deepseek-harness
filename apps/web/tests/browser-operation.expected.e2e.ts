/**
 * Keyless Web verification for `@deepseek-ai/dsh-experimental-desktop-browser`:
 * verifies platform gating, Gateway Typert Remotes (`getStatus`, `prepare`, `cancelPrepare`),
 * preset isolation (`browser-operation` vs `standard`/`minimal`), real AgentLoop execution,
 * and golden session/tool output in `apps/web/tests/expected/browser-operation`.
 */
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { DesktopBrowserActionResult, DesktopBrowserStatus } from '@deepseek-ai/dsh-experimental-desktop-browser/types'
import { SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, expect, it } from 'vitest'
import {
  createStubCliAndBrowser,
  installScriptAdapter,
  launchDesktopBrowserScaffold,
  nextRequestId,
  remoteDesktopBrowser,
  settleSession,
  SNAPSHOT_DIR,
  startBinaryServer,
  textChunks,
  toolCallChunks,
} from './browser-operation.fixture.ts'
import { compareOrRefreshGolden, readPersistedEvents, webSnapshotMode } from './scaffold.ts'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map(fn => fn()))
})

it('gates darwin-arm64 over Gateway Remotes, stages lazily on prepare, preserves standard/minimal, and records read-only browser tool turn', async () => {
  const { mkdtemp } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const binDir = await mkdtemp(join(tmpdir(), 'dsh-db-snap-bin-'))
  cleanups.push(() => rm(binDir, { recursive: true, force: true }))

  const { cliBytes, sha256, executablePath } = await createStubCliAndBrowser(binDir)
  const server = await startBinaryServer(cliBytes)
  cleanups.push(() => server.close())

  const { scaffold, root } = await launchDesktopBrowserScaffold({
    platformOverride: 'darwin-arm64',
    downloadUrl: server.url,
    expectedBinarySha256: sha256,
    executablePath,
  })
  cleanups.push(async () => {
    await scaffold.close()
    await rm(root, { recursive: true, force: true })
  })

  await installScriptAdapter(scaffold, [
    toolCallChunks([{ id: 'nav-1', name: 'browser_navigate', args: { url: 'http://127.0.0.1/notice' } }]),
    toolCallChunks([{ id: 'snap-1', name: 'browser_snapshot', args: { interactiveOnly: true } }]),
    toolCallChunks([{ id: 'read-1', name: 'browser_read', args: { mode: 'text' } }]),
    toolCallChunks([{ id: 'close-1', name: 'browser_close', args: {} }]),
    textChunks('Comparison complete: source http://127.0.0.1/notice (2026-03-01). Missing fields: budget cap.'),
  ])

  const initial = await remoteDesktopBrowser<DesktopBrowserStatus>(scaffold, 'getStatus')
  expect(initial.supportedPlatform).toBe(true)
  expect(initial.presetAvailable).toBe(true)
  expect(initial.stage).toBe('not_ready')

  const presets = await scaffold.ctx.agentPresets.compositionInventory()
  expect(presets.map(p => p.id)).toContain('browser-operation')
  expect(presets.find(p => p.id === 'standard')?.rows.some(r => r.moduleName.includes('browser-operation'))).toBe(false)
  expect(presets.find(p => p.id === 'minimal')?.rows.some(r => r.moduleName.includes('browser-operation'))).toBe(false)

  // Explicit first-use prepare over Gateway Remote.
  const prepared = await remoteDesktopBrowser<DesktopBrowserActionResult>(scaffold, 'prepare')
  expect(prepared.ok).toBe(true)
  expect(prepared.status.stage).toBe('ready')
  expect(prepared.status.dependencyReady).toBe(true)
  expect(prepared.status.browserReady).toBe(true)

  const created = await scaffold.ctx.sessionController.create({
    cwd: scaffold.workspaceCwd,
    agentPreset: 'browser-operation',
  })
  await scaffold.ctx.sessionController.prompt({
    sessionId: created.sessionId,
    requestId: nextRequestId('snap-prompt'),
    mode: 'queue',
    content: [{ type: 'text', text: 'Collect public notice summary.' }],
  }, new AbortController().signal)

  await settleSession(scaffold, created.sessionId)
  const events = await readPersistedEvents(scaffold, SessionId(created.sessionId))

  const toolNames = events
    .filter((event): event is Extract<typeof event, { type: 'tool/call' }> => event.type === 'tool/call')
    .map(event => event.data.name)
  const toolResults = events
    .filter((event): event is Extract<typeof event, { type: 'tool/result' }> => event.type === 'tool/result')
    .map(event => ({
      isError: event.data.message.isError === true,
      meta: event.data.meta,
    }))

  expect(toolNames).toEqual(['browser_navigate', 'browser_snapshot', 'browser_read', 'browser_close'])

  const snapshotSummary = {
    initialStage: initial.stage,
    preparedStage: prepared.status.stage,
    toolNames,
    toolResults,
  }

  await compareOrRefreshGolden(
    join(SNAPSHOT_DIR, 'gateway-and-tools.expected.json'),
    JSON.stringify(snapshotSummary, null, 2),
    webSnapshotMode(),
  )
}, 120_000)

it('reports unsupported platform cleanly through Gateway when host is non-macOS-arm64', async () => {
  const { scaffold, root } = await launchDesktopBrowserScaffold({
    platformOverride: 'linux-x64',
  })
  cleanups.push(async () => {
    await scaffold.close()
    await rm(root, { recursive: true, force: true })
  })

  const status = await remoteDesktopBrowser<DesktopBrowserStatus>(scaffold, 'getStatus')
  expect(status.supportedPlatform).toBe(false)
  expect(status.presetAvailable).toBe(false)
  expect(status.stage).toBe('unsupported')
  expect(status.code).toBe('UNSUPPORTED_PLATFORM')

  const presets = await scaffold.ctx.agentPresets.compositionInventory()
  expect(presets.some(p => p.id === 'browser-operation')).toBe(false)
}, 120_000)
