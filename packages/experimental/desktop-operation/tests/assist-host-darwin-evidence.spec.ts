/**
 * Deterministic, 100% in-memory-guarded behavior coverage targeting `f215a338b4b7477ff834f0f63197ab1cb71d0184`
 * Host evidence handling, strict single-line Recovery ABI, confirmed-exit lease retention, per-call v4 evidence,
 * read-only history header/capability guards, `pending-spawn` vs `boundSessionId` reconciliation with
 * `DEFAULT_DARWIN_TEARDOWN_SENTINEL_MARKER`, and `runInstalledDiagnostic` in `src/assist-host.ts`.
 *
 * Target revision: `f215a338b4b7477ff834f0f63197ab1cb71d0184` (stronger per-call v4 evidence, strict
 * single-line recovery ABI, TERM->KILL confirmed exit & lease retention, `boundSessionId` ownership,
 * and fail-closed read-only history/unreadable log checks; intentionally NOT weakened for older `eb9878ee12`).
 *
 * Strict safety: `node:child_process` and `process.kill` are completely intercepted in memory;
 * zero real `ps`, `lsof`, `stat`, `codesign`, helper binaries, or OS signals ever execute.
 */
import type { ChildProcess, SpawnOptions, SpawnSyncOptions, SpawnSyncReturns } from 'node:child_process'
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import { AssistActionsWriter } from '../src/assist-actions-store.ts'
import {
  DEFAULT_DARWIN_TEARDOWN_SENTINEL_MARKER,
  deriveSealedAppBundlePaths,
  DesktopAssistService,
  type DesktopAssistHostOps,
  type SealedAssistBundlePaths,
} from '../src/assist-host.ts'
import { DESKTOP_ASSIST_PRESET_ID } from '../src/assist-service.ts'
import {
  activeTeardownPath,
  launchTokenPath,
  listPendingTeardownConfirmations,
  posixFsTeardownOps,
  publishActiveTeardownRecord,
  type TeardownPlatformOps,
} from '../src/assist-teardown.ts'
import { acquireDesktopLease } from '../src/lease.ts'
import { lockFilePath } from '../src/state-directory.ts'

interface FakeChildHandle {
  readonly proc: ChildProcess
  readonly stdout: PassThrough
  readonly stderr: PassThrough
  readonly killSignals: string[]
  emitExit(code: number | null): void
  emitClose(code: number | null): void
  emitError(err: Error): void
}

interface FakeSyncReply {
  readonly status: number | null
  readonly stdout: string | Buffer | null
  readonly stderr: string | Buffer | null
  readonly error?: Error
}

type SyncHandlerFn = (
  command: string,
  args: readonly string[],
  options?: SpawnSyncOptions,
) => FakeSyncReply

type SpawnHandlerFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions | undefined,
  child: FakeChildHandle,
) => void

const osMock = vi.hoisted(() => ({
  syncCalls: [] as Array<{ readonly command: string; readonly args: readonly string[] }>,
  spawnCalls: [] as Array<{ readonly command: string; readonly args: readonly string[]; readonly child: FakeChildHandle }>,
  syncHandler: undefined as SyncHandlerFn | undefined,
  spawnHandler: undefined as SpawnHandlerFn | undefined,
  throwOnChildKill: false,
}))

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  const forbid = (name: string) => (..._args: unknown[]): never => {
    throw new Error(`assist-host-darwin-evidence safety guard: unexpected child_process.${name}()`)
  }
  const makeFakeChild = (): FakeChildHandle => {
    const proc = new actual.ChildProcess()
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    const killSignals: string[] = []
    proc.stdout = stdout
    proc.stderr = stderr
    proc.kill = (signal?: NodeJS.Signals | number) => {
      killSignals.push(String(signal ?? 'SIGTERM'))
      if (osMock.throwOnChildKill) {
        throw new Error('ESRCH: simulated exited')
      }
      return true
    }
    return {
      proc,
      stdout,
      stderr,
      killSignals,
      emitExit(code: number | null): void {
        stdout.end()
        stderr.end()
        proc.emit('exit', code, null)
        proc.emit('close', code, null)
      },
      emitClose(code: number | null): void {
        proc.emit('close', code, null)
      },
      emitError(err: Error): void {
        proc.emit('error', err)
      },
    }
  }

  return {
    ...actual,
    spawnSync: ((command: string, args?: readonly string[], options?: SpawnSyncOptions): SpawnSyncReturns<string> => {
      const argList = args === undefined ? [] : [...args]
      osMock.syncCalls.push({ command, args: argList })
      if (osMock.syncHandler === undefined) {
        throw new Error(`assist-host-darwin-evidence safety guard: unmocked spawnSync(${command} ${argList.join(' ')})`)
      }
      const reply = osMock.syncHandler(command, argList, options)
      return {
        pid: 0,
        output: [null, typeof reply.stdout === 'string' ? reply.stdout : '', typeof reply.stderr === 'string' ? reply.stderr : ''],
        stdout: reply.stdout as string,
        stderr: reply.stderr as string,
        status: reply.status,
        signal: null,
        ...(reply.error === undefined ? {} : { error: reply.error }),
      }
    }) as typeof actual.spawnSync,
    spawn: ((command: string, args?: readonly string[], options?: SpawnOptions): ChildProcess => {
      const argList = args === undefined ? [] : [...args]
      const child = makeFakeChild()
      osMock.spawnCalls.push({ command, args: argList, child })
      if (osMock.spawnHandler === undefined) {
        throw new Error(`assist-host-darwin-evidence safety guard: unmocked spawn(${command} ${argList.join(' ')})`)
      }
      osMock.spawnHandler(command, argList, options, child)
      return child.proc
    }) as typeof actual.spawn,
    exec: Object.assign(forbid('exec'), { __promisify__: forbid('exec.__promisify__') }) as typeof actual.exec,
    execSync: forbid('execSync') as typeof actual.execSync,
    execFile: Object.assign(forbid('execFile'), { __promisify__: forbid('execFile.__promisify__') }) as typeof actual.execFile,
    execFileSync: forbid('execFileSync') as typeof actual.execFileSync,
    fork: forbid('fork') as typeof actual.fork,
  }
})

const cleanups: Array<() => Promise<unknown>> = []
let processKillSpy: MockInstance | undefined

async function makeTempDir(prefix = 'assist-darwin-ev-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

function makeSealedPaths(rootDir: string): SealedAssistBundlePaths {
  const nodePath = join(rootDir, 'OctopusEv.app/Contents/Resources/resources/node')
  const derived = deriveSealedAppBundlePaths(nodePath)
  if (derived === undefined) throw new Error('expected sealed bundle paths')
  return derived
}

async function ensureExecutableHelper(sealed: SealedAssistBundlePaths): Promise<void> {
  await mkdir(join(sealed.appRoot, 'Contents/Helpers'), { recursive: true })
  await writeFile(sealed.helperPath, '#!/bin/sh\nexit 0\n', 'utf8')
  await chmod(sealed.helperPath, 0o755)
}

function makeInertTeardownOps(overrides: Partial<TeardownPlatformOps> = {}): TeardownPlatformOps {
  return {
    ...posixFsTeardownOps,
    probeProcessGroupAlive: () => false,
    inspectProcess: () => undefined,
    waitpidNoHang: () => 'echild',
    signalProcess: () => 'esrch',
    scanTokenHolders: async () => ({ complete: true, holders: [] }),
    probeSentinelEof: async () => true,
    probeFlockFree: async () => true,
    ...overrides,
  }
}

function makeService(
  home: string,
  appData: string,
  sealed: SealedAssistBundlePaths,
  overrides: Partial<DesktopAssistHostOps> = {},
): DesktopAssistService {
  return new DesktopAssistService({}, [], {
    execPath: () => sealed.nodePath,
    env: () => ({ OCTOPUS_APP_DATA: appData }),
    dshHome: () => home,
    platform: () => 'darwin',
    arch: () => 'arm64',
    teardownOps: makeInertTeardownOps(),
    verifyCarrierAncestry: () => true,
    ...overrides,
  })
}

beforeEach(() => {
  osMock.syncCalls.length = 0
  osMock.spawnCalls.length = 0
  osMock.syncHandler = undefined
  osMock.spawnHandler = undefined
  osMock.throwOnChildKill = false
  processKillSpy = vi.spyOn(process, 'kill').mockImplementation((pid, sig) => {
    throw new Error(`assist-host-darwin-evidence safety guard: unexpected process.kill(${String(pid)}, ${String(sig)})`)
  })
})

afterEach(async () => {
  try {
    vi.useRealTimers()
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
    expect(processKillSpy).not.toHaveBeenCalled()
  } finally {
    processKillSpy?.mockRestore()
    processKillSpy = undefined
  }
})

describe('Target f215a338b4 per-call v4 evidence, read-only history policy, and capability guards', () => {
  it('preserves per-call v4 evidence without turn-abort overwrite, sanitizes labels, checks capability, and isolates orphaned actions', async () => {
    const base = await makeTempDir()
    const home = join(base, 'home')
    const appData = join(base, 'app-data')
    const sessionsDir = join(home, 'sessions')
    const nestedDir = join(sessionsDir, 'sub', 'a', 'b', 'too-deep')
    await mkdir(nestedDir, { recursive: true })
    await mkdir(appData, { recursive: true })
    const sealed = makeSealedPaths(base)
    await ensureExecutableHelper(sealed)

    const sid = SessionId('sess-v4-evidence')
    const orphanSid = SessionId('sess-v4-orphan')
    const jsonlPath = join(sessionsDir, 'sub', `${sid}.jsonl`)

    /* Write real v4 JSONL covering source.callId, toolCallId fallback, ABORTED, AbortError, isError, and bad rows. */
    await writeFile(jsonlPath, [
      JSON.stringify({ version: 4, id: sid, createdAt: 1000, isSeeded: false, agentPreset: DESKTOP_ASSIST_PRESET_ID }),
      'not-json-line',
      '[]',
      JSON.stringify({ type: 'tool/result', seq: 1, data: 'not-an-object' }),
      JSON.stringify({ type: 'tool/result', seq: 2, data: { message: 'not-an-object' } }),
      JSON.stringify({ type: 'tool/result', seq: 3, data: { message: { role: 'tool', source: {} } } }),
      /* 1. Succeeded via data.message.source.callId. */
      JSON.stringify({
        type: 'tool/result',
        seq: 4,
        data: {
          turn: 1,
          message: { role: 'tool', source: { kind: 'tool', callId: 'tc-ok' }, isError: false },
        },
      }),
      /* 2. Succeeded via toolCallId in turn 2: later turn/end aborted MUST NOT overwrite this per-call success. */
      JSON.stringify({
        type: 'tool/result',
        seq: 5,
        data: {
          turn: 2,
          message: { role: 'tool', toolCallId: 'tc-turn-ok', isError: false },
        },
      }),
      JSON.stringify({
        type: 'turn/end',
        seq: 6,
        data: { turn: 2, reason: { kind: 'aborted' } },
      }),
      /* 3. Explicit per-call cancellation via data.error.code === 'ABORTED'. */
      JSON.stringify({
        type: 'tool/result',
        seq: 7,
        data: {
          turn: 3,
          message: { role: 'tool', source: { kind: 'tool', callId: 'tc-err-abort' }, isError: true },
          error: { code: 'ABORTED', message: 'cancelled' },
        },
      }),
      /* 4. Explicit per-call cancellation via data.error.name === 'AbortError'. */
      JSON.stringify({
        type: 'tool/result',
        seq: 8,
        data: {
          turn: 4,
          message: { role: 'tool', source: { kind: 'tool', callId: 'tc-abort-name' }, isError: true },
          error: { name: 'AbortError', message: 'aborted' },
        },
      }),
      /* 5. Non-abort error via msg.isError === true -> missing-or-unknown. */
      JSON.stringify({
        type: 'tool/result',
        seq: 9,
        data: {
          turn: 5,
          message: { role: 'tool', source: { kind: 'tool', callId: 'tc-is-err' }, isError: true },
        },
      }),
    ].join('\n') + '\n')

    /* Depth > 3 session file is ignored during scan without marking directory unreadable. */
    await writeFile(join(nestedDir, 'ignored-deep.jsonl'), JSON.stringify({ version: 4, id: 'deep-id' }) + '\n')

    const dbPath = join(home, 'desktop-assist-actions.sqlite')
    const writer = await AssistActionsWriter.open(dbPath, 100)
    writer.recordTaskStart({
      sessionId: sid,
      createdAtMs: 1000,
      appDisplayName: 'Fixture App',
      mode: 'edit',
      teardownConfirmed: false,
      targetAppInstance: { pid: 9001, startTimeMs: 1000, bundleId: 'dev.octopus.fixture' },
    })
    writer.recordTaskStart({
      sessionId: orphanSid,
      createdAtMs: 2000,
      appDisplayName: 'Orphan App',
      mode: 'edit',
      teardownConfirmed: false,
      targetAppInstance: { pid: 9002, startTimeMs: 2000, bundleId: 'dev.octopus.fixture' },
    })

    const addAction = (
      sessionId: string,
      actionId: string,
      toolCallId: string,
      fieldLabel: string,
      phase: 'prepared' | 'verified' | 'not-submitted' | 'rejected' | 'unknown',
    ): void => {
      writer.persistPrepared({
        actionId,
        sessionId,
        toolCallId,
        controlRef: `ctrl_${actionId}`,
        windowRef: 'win_1',
        fieldLabel,
        createdAtMs: 1000,
        updatedAtMs: 1000,
        documentId: join(base, 'doc.txt'),
        controlIdentifier: `field_${actionId}`,
        sanitizedEvidence: 'prepared',
      })
      if (phase !== 'prepared') {
        writer.persistFinalPhase(actionId, phase, `final:${phase}`, 1100)
      }
    }

    addAction(sid, 'act-ok', 'tc-ok', '  \x07Title\x1fField  ', 'verified')
    addAction(sid, 'act-turn-ok', 'tc-turn-ok', '\x00\x1f', 'verified')
    addAction(sid, 'act-err-aborted', 'tc-err-abort', 'A'.repeat(100), 'verified')
    addAction(sid, 'act-abort-name', 'tc-abort-name', 'Abort Name Field', 'verified')
    addAction(sid, 'act-ver-unavail', 'tc-is-err', 'Unavail Field', 'verified')
    addAction(sid, 'act-not-sub', 'tc-none-1', 'Not Submitted', 'not-submitted')
    addAction(sid, 'act-rejected', 'tc-none-2', 'Declined Field', 'rejected')
    addAction(sid, 'act-unresolved', 'tc-none-3', 'Pending Field', 'unknown')
    addAction(orphanSid, 'act-orphan', 'tc-orphan', 'Orphan Field', 'prepared')
    writer.markTaskTeardownConfirmed(sid)
    writer.markTaskTeardownConfirmed(orphanSid)
    writer.close()

    const svc = makeService(home, appData, sealed)
    const sessionRes = await svc.readRecoveryActions({ kind: 'session', sessionId: sid })
    expect(sessionRes.status).toBe('ok')
    if (sessionRes.status === 'ok') {
      const byId = new Map(sessionRes.actions.map(a => [a.actionId, a]))
      expect(byId.get('act-ok')).toMatchObject({ outcome: 'verified', fieldLabel: 'Title Field', recoveryEligible: false })
      expect(byId.get('act-turn-ok')).toMatchObject({ outcome: 'verified', fieldLabel: 'Field', recoveryEligible: false })
      expect(byId.get('act-err-aborted')?.outcome).toBe('verified-cancelled')
      expect(byId.get('act-err-aborted')?.fieldLabel).toHaveLength(80)
      expect(byId.get('act-abort-name')).toMatchObject({ outcome: 'verified-cancelled', recoveryEligible: false })
      expect(byId.get('act-ver-unavail')).toMatchObject({ outcome: 'verified-unavailable', recoveryEligible: false })
      expect(byId.get('act-not-sub')).toMatchObject({ outcome: 'not-submitted', recoveryEligible: false })
      expect(byId.get('act-rejected')).toMatchObject({ outcome: 'rejected', recoveryEligible: false })
      expect(byId.get('act-unresolved')).toMatchObject({ outcome: 'unresolved', recoveryEligible: true })
    }

    /* Orphaned request returns ONLY actions whose session JSONL does not exist on disk. */
    expect(await svc.readRecoveryActions({ kind: 'orphaned' })).toEqual({
      status: 'ok',
      actions: [{
        sessionId: orphanSid,
        actionId: 'act-orphan',
        fieldLabel: 'Orphan Field',
        outcome: 'unresolved',
        recoveryEligible: true,
      }],
    })

    /* Missing local capability (unverified ancestry) preserves cold read while disabling recoveryEligible. */
    const noCapSvc = makeService(home, appData, sealed, { verifyCarrierAncestry: () => false })
    const noCapSession = await noCapSvc.readRecoveryActions({ kind: 'session', sessionId: sid })
    expect(noCapSession.status).toBe('ok')
    if (noCapSession.status === 'ok') {
      expect(noCapSession.actions.find(a => a.actionId === 'act-unresolved')?.recoveryEligible).toBe(false)
    }
    const noCapOrphan = await noCapSvc.readRecoveryActions({ kind: 'orphaned' })
    expect(noCapOrphan.status).toBe('ok')
    if (noCapOrphan.status === 'ok') {
      expect(noCapOrphan.actions[0]?.recoveryEligible).toBe(false)
    }

    /* When active-teardown.json is present, recovery is blocked -> recoveryEligible becomes false. */
    await publishActiveTeardownRecord(activeTeardownPath(appData), {
      schemaVersion: 1,
      runId: 'run-blocking-rec',
      phase: 'pending-spawn',
      createdAtMs: 3000,
      canonicalLockPath: lockFilePath(appData),
      legacyLockPaths: [],
      tokenPath: launchTokenPath(appData, 'run-blocking-rec'),
      tokenDev: '1',
      tokenInode: '2',
    }, posixFsTeardownOps)
    const blockedRes = await svc.readRecoveryActions({ kind: 'session', sessionId: sid })
    expect(blockedRes.status).toBe('ok')
    if (blockedRes.status === 'ok') {
      expect(blockedRes.actions.find(a => a.actionId === 'act-unresolved')?.recoveryEligible).toBe(false)
    }

    /* Unreadable/corrupt JSONL in sessionsDir makes orphaned query fail closed as unavailable. */
    await writeFile(join(sessionsDir, 'bad-header.jsonl'), '{broken-header\n')
    expect(await svc.readRecoveryActions({ kind: 'orphaned' })).toEqual({ status: 'unavailable' })

    /* Missing sessions directory (ENOENT) is empty-first-use; non-directory sessions path fails closed. */
    const emptyHome = join(base, 'empty-home')
    await mkdir(emptyHome, { recursive: true })
    const emptySvc = makeService(emptyHome, join(base, 'empty-app'), sealed)
    expect(await emptySvc.readRecoveryActions({ kind: 'orphaned' })).toEqual({ status: 'ok', actions: [] })

    const brokenHome = join(base, 'broken-home')
    await mkdir(brokenHome, { recursive: true })
    await writeFile(join(brokenHome, 'sessions'), 'not-a-directory')
    const brokenSvc = makeService(brokenHome, join(base, 'broken-app'), sealed)
    expect(await brokenSvc.readRecoveryActions({ kind: 'orphaned' })).toEqual({ status: 'unavailable' })

    /* Corrupt SQLite database makes readRecoveryActions and runRecoveryCheck fail closed as unavailable. */
    const corruptDbHome = join(base, 'corrupt-db-home')
    await mkdir(corruptDbHome, { recursive: true })
    await writeFile(join(corruptDbHome, 'desktop-assist-actions.sqlite'), 'corrupt-sqlite')
    const corruptDbSvc = makeService(corruptDbHome, join(base, 'corrupt-db-app'), sealed)
    expect(await corruptDbSvc.readRecoveryActions({ kind: 'session', sessionId: sid })).toEqual({ status: 'unavailable' })
    expect(await corruptDbSvc.runRecoveryCheck({ sessionId: sid, actionId: 'act-ok' })).toEqual({ status: 'unavailable' })
  })

  it('rejects conflicting, cwd-bearing, seeded, or duplicate session headers before recovery inspection or execution', async () => {
    const base = await makeTempDir()
    const home = join(base, 'home')
    const appData = join(base, 'app-data')
    const sessionsDir = join(home, 'sessions')
    await mkdir(sessionsDir, { recursive: true })
    await mkdir(appData, { recursive: true })
    const sealed = makeSealedPaths(base)
    const doc = join(base, 'granted.txt')
    await writeFile(doc, 'ok')

    const sidBadHeader = SessionId('sess-bad-hdr')
    const sidDup = SessionId('sess-dup-hdr')
    await writeFile(
      join(sessionsDir, `${sidBadHeader}.jsonl`),
      JSON.stringify({ version: 4, id: sidBadHeader, createdAt: 1000, isSeeded: false, cwd: '/tmp', agentPreset: DESKTOP_ASSIST_PRESET_ID }) + '\n',
    )
    const dupLine = JSON.stringify({ version: 4, id: sidDup, createdAt: 1000, isSeeded: false, agentPreset: DESKTOP_ASSIST_PRESET_ID }) + '\n'
    await writeFile(join(sessionsDir, 'dup-a.jsonl'), dupLine)
    await writeFile(join(sessionsDir, 'dup-b.jsonl'), dupLine)

    const dbPath = join(home, 'desktop-assist-actions.sqlite')
    const writer = await AssistActionsWriter.open(dbPath, 100)
    for (const sid of [sidBadHeader, sidDup]) {
      writer.recordTaskStart({
        sessionId: sid,
        createdAtMs: 1000,
        appDisplayName: 'Conflict App',
        mode: 'edit',
        teardownConfirmed: false,
        targetAppInstance: { pid: 9050, startTimeMs: 1000, bundleId: 'dev.octopus.conflict' },
      })
      writer.persistPrepared({
        actionId: `act-${sid}`,
        sessionId: sid,
        toolCallId: `tc-${sid}`,
        controlRef: 'ctrl_1',
        windowRef: 'win_0',
        fieldLabel: 'Field',
        createdAtMs: 1000,
        updatedAtMs: 1000,
        documentId: doc,
        controlIdentifier: 'field_1',
        sanitizedEvidence: 'prepared',
      })
      writer.markTaskTeardownConfirmed(sid)
    }
    writer.close()

    const svc = makeService(home, appData, sealed)
    for (const sid of [sidBadHeader, sidDup]) {
      expect(await svc.readRecoveryActions({ kind: 'session', sessionId: sid })).toEqual({ status: 'unavailable' })
      expect(await svc.runRecoveryCheck({ sessionId: sid, actionId: `act-${sid}` })).toEqual({ status: 'unavailable' })
    }
    expect(osMock.spawnCalls).toHaveLength(0)
  })
})

describe('Target f215a338b4 strict Recovery ABI, TERM->KILL confirmed exit, lease retention, and symlink scope guard', () => {
  it('enforces single-line JSON ABI, native confirmation flags, symlink rejection, and TERM->KILL confirmed-exit lease retention', async () => {
    const base = await makeTempDir()
    const home = join(base, 'home')
    const appData = join(base, 'app-data')
    const scopeDir = join(base, 'scope')
    const realSub = join(base, 'real', 'sub')
    await mkdir(home, { recursive: true })
    await mkdir(appData, { recursive: true })
    await mkdir(scopeDir, { recursive: true })
    await mkdir(realSub, { recursive: true })
    const grantedDoc = join(scopeDir, 'fixtureA.txt')
    await writeFile(grantedDoc, 'authorized')
    await writeFile(join(base, 'real', 'fixtureA.txt'), 'outside')
    await symlink(realSub, join(scopeDir, 'jump'))
    const sealed = makeSealedPaths(base)
    await ensureExecutableHelper(sealed)

    const sid = SessionId('sess-rec-check')
    const dbPath = join(home, 'desktop-assist-actions.sqlite')
    const writer = await AssistActionsWriter.open(dbPath, 100)
    writer.recordTaskStart({
      sessionId: sid,
      createdAtMs: 1000,
      appDisplayName: 'Recovery App',
      mode: 'edit',
      teardownConfirmed: false,
      targetAppInstance: { pid: 9101, startTimeMs: 5555, bundleId: 'dev.octopus.rec' },
    })
    writer.persistPrepared({
      actionId: 'act-valid',
      sessionId: sid,
      toolCallId: 'tc-1',
      controlRef: 'ctrl_1',
      windowRef: 'win_3',
      fieldLabel: 'Amount',
      createdAtMs: 1000,
      updatedAtMs: 1000,
      documentId: grantedDoc,
      controlIdentifier: 'amount_field',
      sanitizedEvidence: 'prepared',
    })
    writer.persistPrepared({
      actionId: 'act-symlink-escape',
      sessionId: sid,
      toolCallId: 'tc-2',
      controlRef: 'ctrl_2',
      windowRef: 'custom_ref',
      fieldLabel: 'Escape',
      createdAtMs: 1000,
      updatedAtMs: 1000,
      documentId: `${scopeDir}/jump/../fixtureA.txt`,
      controlIdentifier: 'escape_field',
      sanitizedEvidence: 'prepared',
    })
    writer.persistPrepared({
      actionId: 'act-verified',
      sessionId: sid,
      toolCallId: 'tc-3',
      controlRef: 'ctrl_3',
      windowRef: 'win_0',
      fieldLabel: 'Done',
      createdAtMs: 1000,
      updatedAtMs: 1000,
      documentId: grantedDoc,
      controlIdentifier: 'done_field',
      sanitizedEvidence: 'prepared',
    })
    writer.persistPrepared({
      actionId: 'act-custom-win',
      sessionId: sid,
      toolCallId: 'tc-4',
      controlRef: 'ctrl_4',
      windowRef: 'non_numeric_window',
      fieldLabel: 'Fallback Window',
      createdAtMs: 1000,
      updatedAtMs: 1000,
      documentId: grantedDoc,
      controlIdentifier: 'fallback_field',
      sanitizedEvidence: 'prepared',
    })
    writer.persistFinalPhase('act-verified', 'verified', 'verified', 1050)
    writer.markTaskTeardownConfirmed(sid)
    writer.close()

    /* 1. Symlink parent traversal refuses without spawning helper. */
    const defaultSvc = makeService(home, appData, sealed)
    expect(await defaultSvc.runRecoveryCheck({ sessionId: sid, actionId: 'act-symlink-escape' }))
      .toEqual({ status: 'manual-inspection' })
    expect(osMock.spawnCalls).toHaveLength(0)

    /* Non-matching windowRef falls back to --window-index 0. */
    osMock.spawnHandler = (_cmd, args, _opts, child) => {
      expect(args[args.indexOf('--window-index') + 1]).toBe('0')
      queueMicrotask(() => {
        child.stdout.write(JSON.stringify({ ok: true, status: 'checked', empty: false }) + '\n')
        child.emitExit(0)
      })
    }
    expect(await defaultSvc.runRecoveryCheck({ sessionId: sid, actionId: 'act-custom-win' }))
      .toEqual({ status: 'checked', empty: false })

    /* Blocked recovery while prior reconciliation fails returns unavailable with zero helper spawns. */
    const blockedAppData = join(base, 'blocked-rec-app')
    await mkdir(blockedAppData, { recursive: true })
    await publishActiveTeardownRecord(activeTeardownPath(blockedAppData), {
      schemaVersion: 1,
      runId: 'run-block-check',
      phase: 'pending-spawn',
      createdAtMs: 1200,
      canonicalLockPath: lockFilePath(blockedAppData),
      legacyLockPaths: [],
      tokenPath: launchTokenPath(blockedAppData, 'run-block-check'),
      tokenDev: '1',
      tokenInode: '2',
    }, posixFsTeardownOps)
    let blockedClock = 0
    const blockedCheckSvc = makeService(home, blockedAppData, sealed, {
      teardownOps: makeInertTeardownOps({
        nowMs: () => blockedClock,
        sleep: async (ms) => { blockedClock += ms },
        scanTokenHolders: async () => ({ complete: false, holders: [] }),
      }),
    })
    osMock.spawnCalls.length = 0
    expect(await blockedCheckSvc.runRecoveryCheck({ sessionId: sid, actionId: 'act-valid' }))
      .toEqual({ status: 'unavailable' })
    expect(osMock.spawnCalls).toHaveLength(0)

    /* 2. Already-verified action is ineligible -> unavailable. */
    expect(await defaultSvc.runRecoveryCheck({ sessionId: sid, actionId: 'act-verified' }))
      .toEqual({ status: 'unavailable' })

    /* 3. Clean single-line JSON succeeds and verifies confirmation flags + --window-index 3. */
    osMock.spawnHandler = (cmd, args, _opts, child) => {
      expect(cmd).toBe(sealed.helperPath)
      expect(args).toContain('--recovery-check')
      expect(args).toContain('--confirmed-terminated')
      expect(args).toContain('--require-native-confirm')
      expect(args[args.indexOf('--window-index') + 1]).toBe('3')
      queueMicrotask(() => {
        child.stderr.write('drained stderr line\n')
        child.stdout.write(JSON.stringify({ ok: true, status: 'checked', empty: true }) + '\n')
        child.emitExit(0)
      })
    }
    expect(await defaultSvc.runRecoveryCheck({ sessionId: sid, actionId: 'act-valid' }))
      .toEqual({ status: 'checked', empty: true })

    /* 4. Strict single-line ABI: reject noisy multi-line stdout, missing ok:false on negative receipts, bad exits, and arrays. */
    const replyCases: Array<[string, number | null, string, { status: string; empty?: boolean }]> = [
      ['noisy multi-line stdout rejected', 0, `diagnostic noise line\n${JSON.stringify({ ok: true, status: 'checked', empty: true })}\n`, { status: 'unavailable' }],
      ['exit 9 with ok:false checked', 9, JSON.stringify({ ok: false, status: 'checked', empty: false }) + '\n', { status: 'unavailable' }],
      ['exit 0 with ok:false checked', 0, JSON.stringify({ ok: false, status: 'checked', empty: false }) + '\n', { status: 'unavailable' }],
      ['exit 0 without ok field', 0, JSON.stringify({ status: 'checked', empty: false }) + '\n', { status: 'unavailable' }],
      ['null exit code', null, JSON.stringify({ ok: true, status: 'checked', empty: false }) + '\n', { status: 'unavailable' }],
      ['malformed stdout', 0, 'not-json\n', { status: 'unavailable' }],
      ['JSON array stdout', 0, '[]\n', { status: 'unavailable' }],
      ['cancelled missing ok:false rejected', 0, JSON.stringify({ status: 'cancelled' }) + '\n', { status: 'unavailable' }],
      ['cancelled with ok:false accepted', 0, JSON.stringify({ ok: false, status: 'cancelled' }) + '\n', { status: 'cancelled' }],
      ['manual-inspection missing ok:false rejected', 0, JSON.stringify({ status: 'manual-inspection' }) + '\n', { status: 'unavailable' }],
      ['manual-inspection with ok:false accepted', 0, JSON.stringify({ ok: false, status: 'manual-inspection' }) + '\n', { status: 'manual-inspection' }],
      ['unavailable status', 0, JSON.stringify({ ok: false, status: 'unavailable' }) + '\n', { status: 'unavailable' }],
    ]
    for (const [label, exitCode, stdout, expected] of replyCases) {
      osMock.spawnHandler = (_cmd, _args, _opts, child) => {
        queueMicrotask(() => {
          child.stdout.write(stdout)
          child.emitExit(exitCode)
        })
      }
      expect(await defaultSvc.runRecoveryCheck({ sessionId: sid, actionId: 'act-valid' }), label).toEqual(expected)
    }

    /* 5. Child error event and >32 KiB stdout truncation return unavailable and release lease. */
    osMock.spawnHandler = (_cmd, _args, _opts, child) => {
      queueMicrotask(() => {
        child.stdout.write('a'.repeat(40_000))
        child.emitError(new Error('ENOENT'))
      })
    }
    expect(await defaultSvc.runRecoveryCheck({ sessionId: sid, actionId: 'act-valid' }))
      .toEqual({ status: 'unavailable' })

    /* 6. Mid-flight AbortSignal sends SIGTERM then SIGKILL; confirmed exit returns cancelled and releases lease. */
    vi.useFakeTimers()
    const acConfirmed = new AbortController()
    let confirmedChild: FakeChildHandle | undefined
    let resolveConfirmedSpawn: (() => void) | undefined
    const confirmedSpawned = new Promise<void>((r) => { resolveConfirmedSpawn = r })
    osMock.spawnHandler = (_cmd, _args, _opts, child) => {
      confirmedChild = child
      resolveConfirmedSpawn?.()
    }
    const confirmedPromise = defaultSvc.runRecoveryCheck({ sessionId: sid, actionId: 'act-valid' }, acConfirmed.signal)
    await confirmedSpawned
    acConfirmed.abort()
    await vi.advanceTimersByTimeAsync(250)
    expect(confirmedChild?.killSignals).toEqual(['SIGTERM', 'SIGKILL'])
    confirmedChild?.emitExit(null)
    expect(await confirmedPromise).toEqual({ status: 'cancelled' })

    /* 7. Timeout sends SIGTERM then SIGKILL and awaits confirmed exit -> unavailable (lease released). */
    const helperBudgetMs = defaultSvc.policy.confirmationTimeoutMs + defaultSvc.policy.axMessagingTimeoutMs + 2_000
    let timeoutChild: FakeChildHandle | undefined
    let resolveTimeoutSpawn: (() => void) | undefined
    const timeoutSpawned = new Promise<void>((r) => { resolveTimeoutSpawn = r })
    osMock.spawnHandler = (_cmd, _args, _opts, child) => {
      timeoutChild = child
      resolveTimeoutSpawn?.()
    }
    const timeoutPromise = defaultSvc.runRecoveryCheck({ sessionId: sid, actionId: 'act-valid' })
    await timeoutSpawned
    await vi.advanceTimersByTimeAsync(helperBudgetMs + 250)
    expect(timeoutChild?.killSignals).toEqual(['SIGTERM', 'SIGKILL'])
    timeoutChild?.emitExit(null)
    expect(await timeoutPromise).toEqual({ status: 'unavailable' })

    /* 8. Unconfirmed exit (child refuses to exit past 1500 ms hard join) retains lease fail-closed, blocking a second spawn! */
    const retainedAppData = join(base, 'retained-lease-app')
    await mkdir(retainedAppData, { recursive: true })
    const retainedSvc = makeService(home, retainedAppData, sealed)
    const acStuck = new AbortController()
    let stuckChild: FakeChildHandle | undefined
    let resolveStuckSpawn: (() => void) | undefined
    const stuckSpawned = new Promise<void>((r) => { resolveStuckSpawn = r })
    osMock.throwOnChildKill = true
    osMock.spawnHandler = (_cmd, _args, _opts, child) => {
      stuckChild = child
      resolveStuckSpawn?.()
    }
    const stuckPromise = retainedSvc.runRecoveryCheck({ sessionId: sid, actionId: 'act-valid' }, acStuck.signal)
    await stuckSpawned
    acStuck.abort()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(await stuckPromise).toEqual({ status: 'unavailable' })
    /* At t=2000ms: SIGTERM(0) + SIGKILL(250) + hard-join(1500) + 2 bounded 250ms retries(1750, 2000). */
    expect(stuckChild?.killSignals).toEqual(['SIGTERM', 'SIGKILL', 'SIGKILL', 'SIGKILL'])
    osMock.throwOnChildKill = false
    vi.useRealTimers()

    const countBeforeSecond = osMock.spawnCalls.length
    expect(await retainedSvc.runRecoveryCheck({ sessionId: sid, actionId: 'act-valid' }))
      .toEqual({ status: 'unavailable' })
    expect(osMock.spawnCalls).toHaveLength(countBeforeSecond)

    /* 9. Pre-aborted signal returns cancelled immediately without spawning helper. */
    osMock.spawnCalls.length = 0
    const acPre = new AbortController()
    acPre.abort()
    expect(await defaultSvc.runRecoveryCheck({ sessionId: sid, actionId: 'act-valid' }, acPre.signal))
      .toEqual({ status: 'cancelled' })
    expect(osMock.spawnCalls).toHaveLength(0)

    /* 10. Lease contention and platform/sealed/appData/ancestry guards fail closed. */
    const heldLease = await acquireDesktopLease(lockFilePath(appData))
    cleanups.push(() => heldLease.release())
    expect(await defaultSvc.runRecoveryCheck({ sessionId: sid, actionId: 'act-valid' }))
      .toEqual({ status: 'unavailable' })
    await heldLease.release()

    const badPlatformSvc = makeService(home, appData, sealed, { platform: () => 'linux' })
    expect(await badPlatformSvc.runRecoveryCheck({ sessionId: sid, actionId: 'act-valid' }))
      .toEqual({ status: 'unavailable' })

    const unsealedSvc = makeService(home, appData, sealed, { execPath: () => '/usr/local/bin/node' })
    expect(await unsealedSvc.runRecoveryCheck({ sessionId: sid, actionId: 'act-valid' }))
      .toEqual({ status: 'unavailable' })

    const missingAppDataSvc = makeService(home, appData, sealed, { env: () => ({}) })
    expect(await missingAppDataSvc.runRecoveryCheck({ sessionId: sid, actionId: 'act-valid' }))
      .toEqual({ status: 'unavailable' })

    const unverifiedAncestrySvc = makeService(home, appData, sealed, { verifyCarrierAncestry: () => false })
    expect(await unverifiedAncestrySvc.runRecoveryCheck({ sessionId: sid, actionId: 'act-valid' }))
      .toEqual({ status: 'unavailable' })

    /* 11. Throwing runRecoveryHelper fails closed as unavailable (unconfirmed exit, even if aborted). */
    const throwingSvc = makeService(home, appData, sealed, {
      runRecoveryHelper: async () => { throw new Error('helper crashed') },
    })
    expect(await throwingSvc.runRecoveryCheck({ sessionId: sid, actionId: 'act-valid' }))
      .toEqual({ status: 'unavailable' })
  })
})

describe('Target f215a338b4 pending-spawn vs boundSessionId reconciliation, Darwin default sentinel, and installed diagnostic', () => {
  it('clears pending-spawn without confirming unrelated rows, confirms ONLY exact boundSessionId, and fails closed on unbound post-spawn or corrupt DB', async () => {
    const base = await makeTempDir()
    const home = join(base, 'home')
    const appData = join(base, 'app-data')
    await mkdir(home, { recursive: true })
    await mkdir(appData, { recursive: true })
    const sealed = makeSealedPaths(base)

    const dbPath = join(home, 'desktop-assist-actions.sqlite')
    const writer = await AssistActionsWriter.open(dbPath, 100)
    writer.recordTaskStart({
      sessionId: 'sess-bound-1',
      createdAtMs: 5000,
      appDisplayName: 'Bound App',
      mode: 'edit',
      teardownConfirmed: false,
      targetAppInstance: { pid: 9201, startTimeMs: 5000, bundleId: 'dev.octopus.bound' },
    })
    writer.recordTaskStart({
      sessionId: 'sess-unrelated-2',
      createdAtMs: 5001,
      appDisplayName: 'Unrelated App',
      mode: 'edit',
      teardownConfirmed: false,
      targetAppInstance: { pid: 9202, startTimeMs: 5001, bundleId: 'dev.octopus.unrelated' },
    })
    writer.close()

    /* 1. Phase 1 pending-spawn via DEFAULT_DARWIN_TEARDOWN_SENTINEL_MARKER removes record WITHOUT confirming any unrelated row! */
    const recPath = activeTeardownPath(appData)
    const tokPath = launchTokenPath(appData, 'run-pending-darwin')
    await publishActiveTeardownRecord(recPath, {
      schemaVersion: 1,
      runId: 'run-pending-darwin',
      phase: 'pending-spawn',
      createdAtMs: 5000,
      canonicalLockPath: lockFilePath(appData),
      legacyLockPaths: [],
      tokenPath: tokPath,
      tokenDev: '1',
      tokenInode: '2',
    }, posixFsTeardownOps)

    osMock.spawnHandler = (cmd, _args, _opts, child) => {
      expect(cmd).toBe('/usr/sbin/lsof')
      queueMicrotask(() => { child.emitClose(0) })
    }
    const darwinSvc = makeService(home, appData, sealed, {
      teardownOps: DEFAULT_DARWIN_TEARDOWN_SENTINEL_MARKER,
    })
    const pendingRes = await darwinSvc.reconcilePendingRun()
    expect(pendingRes.confirmed).toBe(true)
    expect(pendingRes.removedRecord).toBe(true)
    expect(await listPendingTeardownConfirmations(appData)).toEqual([])
    const afterPending = await darwinSvc.readColdHistoryOverview({ hasAssistSessionTraces: true })
    expect(afterPending.status).toBe('ok')
    if (afterPending.status === 'ok') {
      expect(afterPending.tasks.find(t => t.sessionId === 'sess-bound-1')?.teardownConfirmed).toBe(false)
      expect(afterPending.tasks.find(t => t.sessionId === 'sess-unrelated-2')?.teardownConfirmed).toBe(false)
    }

    /* 2. Post-spawn record WITHOUT sessionId or boundSessionId while DB exists MUST fail closed and retain active-teardown.json! */
    const postSpawnBase = {
      schemaVersion: 1 as const,
      phase: 'helper-published' as const,
      createdAtMs: 5100,
      canonicalLockPath: lockFilePath(appData),
      legacyLockPaths: [] as readonly string[],
      tokenDev: '1',
      tokenInode: '2',
      supervisorPid: 9301,
      supervisorPgid: 9301,
      supervisorStartTime: 'Tue Dec 22 10:00:00 2026',
      supervisorPath: sealed.nodePath,
      helperPid: 9302,
      helperPgid: 9302,
      helperStartTime: 'Tue Dec 22 10:00:00 2026',
      helperPath: sealed.helperPath,
    }
    await publishActiveTeardownRecord(recPath, {
      ...postSpawnBase,
      runId: 'run-unbound-post',
      tokenPath: launchTokenPath(appData, 'run-unbound-post'),
    }, posixFsTeardownOps)
    const inertSvc = makeService(home, appData, sealed)
    const unboundRes = await inertSvc.reconcilePendingRun()
    expect(unboundRes.confirmed).toBe(false)
    expect(unboundRes.removedRecord).toBe(false)
    expect(await posixFsTeardownOps.readFileUtf8(recPath)).toBeDefined()

    /* 3. Post-spawn record WITH exact boundSessionId confirms ONLY sess-bound-1, leaving sess-unrelated-2 unconfirmed! */
    await publishActiveTeardownRecord(recPath, {
      ...postSpawnBase,
      runId: 'run-bound-post',
      tokenPath: launchTokenPath(appData, 'run-bound-post'),
      boundSessionId: 'sess-bound-1',
    }, posixFsTeardownOps)
    const boundRes = await inertSvc.reconcilePendingRun()
    expect(boundRes.confirmed).toBe(true)
    expect(boundRes.removedRecord).toBe(true)
    const afterBound = await inertSvc.readColdHistoryOverview({ hasAssistSessionTraces: true })
    expect(afterBound.status).toBe('ok')
    if (afterBound.status === 'ok') {
      expect(afterBound.tasks.find(t => t.sessionId === 'sess-bound-1')?.teardownConfirmed).toBe(true)
      expect(afterBound.tasks.find(t => t.sessionId === 'sess-unrelated-2')?.teardownConfirmed).toBe(false)
    }

    /* 4. Corrupt SQLite with boundSessionId post-spawn record fails closed and preserves active-teardown.json! */
    const corruptHome = join(base, 'corrupt-home')
    const corruptAppData = join(base, 'corrupt-app-data')
    await mkdir(corruptHome, { recursive: true })
    await mkdir(corruptAppData, { recursive: true })
    await writeFile(join(corruptHome, 'desktop-assist-actions.sqlite'), 'not a sqlite database')
    const corruptRecPath = activeTeardownPath(corruptAppData)
    await publishActiveTeardownRecord(corruptRecPath, {
      ...postSpawnBase,
      runId: 'run-corrupt-db',
      canonicalLockPath: lockFilePath(corruptAppData),
      tokenPath: launchTokenPath(corruptAppData, 'run-corrupt-db'),
      boundSessionId: 'sess-bound-corrupt',
    }, posixFsTeardownOps)

    const corruptSvc = makeService(corruptHome, corruptAppData, sealed)
    const failRes = await corruptSvc.reconcilePendingRun()
    expect(failRes.confirmed).toBe(false)
    expect(failRes.removedRecord).toBe(false)
    expect(await posixFsTeardownOps.readFileUtf8(corruptRecPath)).toBeDefined()
  })

  it('exercises runInstalledDiagnostic across unsealed runtime, missing binary, valid JSON, non-zero exit, and malformed output', async () => {
    const base = await makeTempDir()
    const home = join(base, 'home')
    const appData = join(base, 'app-data')
    await mkdir(home, { recursive: true })
    await mkdir(appData, { recursive: true })
    const sealed = makeSealedPaths(base)

    const unsealedSvc = makeService(home, appData, sealed, {
      execPath: () => '/usr/local/bin/node',
      verifyCarrierAncestry: () => false,
    })
    expect(unsealedSvc.runInstalledDiagnostic().ok).toBe(false)

    const svc = makeService(home, appData, sealed, { verifyCarrierAncestry: () => false })
    expect(svc.runInstalledDiagnostic().ok).toBe(false)

    await mkdir(join(sealed.appRoot, 'Contents/Helpers'), { recursive: true })
    await writeFile(sealed.diagnosticPath, 'placeholder')

    osMock.syncHandler = (cmd, args) => {
      expect(cmd).toBe(sealed.diagnosticPath)
      expect(args).toEqual([])
      return { status: 0, stdout: JSON.stringify({ ok: true, executed: 6, passed: 6, failed: 0 }), stderr: '' }
    }
    const okDiag = svc.runInstalledDiagnostic()
    expect(okDiag.ok).toBe(true)
    expect(okDiag.diagnostic).toEqual({ executed: 6, passed: 6, failed: 0 })

    osMock.syncHandler = () => ({ status: 0, stdout: JSON.stringify({ ok: false }), stderr: '' })
    const emptyDiag = svc.runInstalledDiagnostic()
    expect(emptyDiag.ok).toBe(false)
    expect(emptyDiag.diagnostic).toEqual({ executed: 0, passed: 0, failed: 1 })

    osMock.syncHandler = () => ({ status: 2, stdout: '', stderr: 'failed' })
    expect(svc.runInstalledDiagnostic().ok).toBe(false)

    osMock.syncHandler = () => ({ status: 0, stdout: '{invalid-json', stderr: '' })
    expect(svc.runInstalledDiagnostic().ok).toBe(false)

    osMock.syncHandler = () => ({ status: null, stdout: null, stderr: null, error: new Error('EACCES') })
    expect(svc.runInstalledDiagnostic().ok).toBe(false)
  })
})
