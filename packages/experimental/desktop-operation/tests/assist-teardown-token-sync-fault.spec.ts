/**
 * Isolated single-path fault test for `createRunTokenFile` in `src/assist-teardown.ts` (L894–895):
 * wraps `node:fs/promises.open` strictly inside this file for ONE disposable scratch sentinel path,
 * delegates to the real `open`, lets exclusive creation and `writeFile` execute, injects a single
 * `sync()` error on that handle instance only (never mutating prototypes or globals), preserves the
 * real `handle.close()`, and asserts:
 * - the exact original error propagates,
 * - the real descriptor is closed (`fstatSync(fd)` throws `EBADF`),
 * - retrying the same path fails closed with `EEXIST` without reopening the inode, and
 * - an unaffected sibling positive control succeeds cleanly.
 *
 * Strict safety: `node:child_process` and `process.kill` are intercepted before imports;
 * zero real OS processes, signals, or non-temp filesystem mutations ever occur.
 */
import { fstatSync } from 'node:fs'
import { mkdtemp, readFile, rm, type FileHandle } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import { createRunTokenFile, launchTokenPath } from '../src/assist-teardown.ts'

interface TokenSyncFaultState {
  sentinelPath: string | undefined
  injectedError: Error | undefined
  capturedFd: number | undefined
  writeCalled: number
  syncFaultTriggered: number
  closeCalled: number
}

const faultState = vi.hoisted<TokenSyncFaultState>(() => ({
  sentinelPath: undefined,
  injectedError: undefined,
  capturedFd: undefined,
  writeCalled: 0,
  syncFaultTriggered: 0,
  closeCalled: 0,
}))

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  const forbid = (name: string) => (..._args: unknown[]): never => {
    throw new Error(`assist-teardown-token-sync-fault safety guard: unexpected child_process.${name}()`)
  }
  return {
    ...actual,
    spawn: forbid('spawn') as typeof actual.spawn,
    spawnSync: forbid('spawnSync') as typeof actual.spawnSync,
    exec: Object.assign(forbid('exec'), { __promisify__: forbid('exec.__promisify__') }) as typeof actual.exec,
    execSync: forbid('execSync') as typeof actual.execSync,
    execFile: Object.assign(forbid('execFile'), { __promisify__: forbid('execFile.__promisify__') }) as typeof actual.execFile,
    execFileSync: forbid('execFileSync') as typeof actual.execFileSync,
    fork: forbid('fork') as typeof actual.fork,
  }
})

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  const wrappedOpen: typeof actual.open = async (path, flags, mode) => {
    const handle: FileHandle = await actual.open(path, flags, mode)
    if (
      faultState.sentinelPath !== undefined
      && faultState.injectedError !== undefined
      && String(path) === faultState.sentinelPath
    ) {
      faultState.capturedFd = handle.fd
      const realWriteFile = handle.writeFile.bind(handle)
      const realClose = handle.close.bind(handle)
      const errToThrow = faultState.injectedError
      Object.defineProperty(handle, 'writeFile', {
        configurable: true,
        value: async (...args: Parameters<FileHandle['writeFile']>) => {
          faultState.writeCalled += 1
          return realWriteFile(...args)
        },
      })
      Object.defineProperty(handle, 'sync', {
        configurable: true,
        value: async () => {
          faultState.syncFaultTriggered += 1
          throw errToThrow
        },
      })
      Object.defineProperty(handle, 'close', {
        configurable: true,
        value: async () => {
          faultState.closeCalled += 1
          return realClose()
        },
      })
    }
    return handle
  }
  return {
    ...actual,
    open: wrappedOpen,
  }
})

const cleanups: Array<() => Promise<unknown>> = []
let processKillSpy: MockInstance | undefined

function resetFaultState(): void {
  faultState.sentinelPath = undefined
  faultState.injectedError = undefined
  faultState.capturedFd = undefined
  faultState.writeCalled = 0
  faultState.syncFaultTriggered = 0
  faultState.closeCalled = 0
}

beforeEach(() => {
  resetFaultState()
  processKillSpy = vi.spyOn(process, 'kill').mockImplementation((pid, sig) => {
    throw new Error(`assist-teardown-token-sync-fault safety guard: unexpected process.kill(${String(pid)}, ${String(sig)})`)
  })
})

afterEach(async () => {
  resetFaultState()
  try {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
    expect(processKillSpy).not.toHaveBeenCalled()
  } finally {
    processKillSpy?.mockRestore()
    processKillSpy = undefined
  }
})

describe('createRunTokenFile sync() error cleanup and EEXIST preservation', () => {
  it('closes the FD on sync error, preserves EEXIST on retry, and keeps a sibling control unaffected', async () => {
    const appData = await mkdtemp(join(tmpdir(), 'assist-td-sync-fault-'))
    cleanups.push(() => rm(appData, { recursive: true, force: true }))

    const faultPath = launchTokenPath(appData, 'run-sync-fault')
    const controlPath = launchTokenPath(appData, 'run-sync-control')
    const simulatedSyncError = Object.assign(new Error('EIO: simulated token handle.sync failure'), { code: 'EIO' })

    faultState.sentinelPath = faultPath
    faultState.injectedError = simulatedSyncError

    try {
      await expect(createRunTokenFile(faultPath)).rejects.toBe(simulatedSyncError)
    } finally {
      faultState.sentinelPath = undefined
      faultState.injectedError = undefined
    }

    /* Exclusive create + writeFile ran, sync fault fired once, and real handle.close() ran once. */
    expect(faultState.writeCalled).toBe(1)
    expect(faultState.syncFaultTriggered).toBe(1)
    expect(faultState.closeCalled).toBe(1)
    expect(faultState.capturedFd).toBeTypeOf('number')

    /* Confirm zero usable FD leaked in this process: fstatSync on the closed FD MUST fail with EBADF. */
    let fstatCode: string | undefined
    try {
      fstatSync(faultState.capturedFd!)
    } catch (error: unknown) {
      fstatCode = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : undefined
    }
    expect(fstatCode).toBe('EBADF')

    /* The token file exists on disk with written contents, so a same-path retry MUST fail closed with EEXIST. */
    expect(await readFile(faultPath, 'utf8')).toBe('octopus-assist-run-token\n')
    await expect(createRunTokenFile(faultPath)).rejects.toMatchObject({ code: 'EEXIST' })

    /* Unaffected sibling positive control succeeds cleanly with a live FD and closes without error. */
    const controlToken = await createRunTokenFile(controlPath)
    cleanups.push(() => controlToken.close())
    expect(controlToken.fd).toBeGreaterThan(2)
    expect(Number(controlToken.ino)).toBeGreaterThan(0)
    expect(fstatSync(controlToken.fd).ino.toString()).toBe(controlToken.ino)
    await controlToken.close()
    cleanups.pop()
  })
})
