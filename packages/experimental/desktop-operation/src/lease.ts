/**
 * Cross-platform process-wide shared-desktop lease.
 * On POSIX, takes a nonblocking exclusive `flock` on `<appData>/agent-desktop.lock` (shared across backends)
 * and never unlinks the file. On Windows, binds the first instance of an exclusive named pipe derived from
 * `appDataDirectory` without loading the POSIX flock addon.
 * @module @deepseek-ai/dsh-experimental-desktop-operation/lease
 */

import { mkdir, open, stat, type FileHandle } from 'node:fs/promises'
import { createServer, type Server } from 'node:net'
import { dirname } from 'node:path'
import { windowsDesktopLeasePipePath } from './state-directory.ts'

/** Stderr line a second supervisor writes before it exits. */
export const SHARED_DESKTOP_LEASE_HELD = 'desktop-operation: shared desktop lease is held'

/** Another live descriptor or named-pipe listener already holds the desktop lease. */
export class DesktopLeaseBusyError extends Error {
  constructor() {
    super(SHARED_DESKTOP_LEASE_HELD)
    this.name = 'DesktopLeaseBusyError'
  }
}

/** The locked inode is no longer the file at the lock path. */
export class DesktopLeaseUnstableError extends Error {
  constructor() {
    super('desktop-operation: lock inode changed')
    this.name = 'DesktopLeaseUnstableError'
  }
}

interface LeaseBackend {
  readonly fd: number | undefined
  readonly pipePath?: string
  close(): Promise<void>
}

/** One held desktop lease (POSIX flock descriptor or Windows first-instance named pipe). */
export class DesktopLease {
  private closed = false

  /**
   * @param backend - underlying POSIX file handle or Windows named-pipe server.
   */
  constructor(private readonly backend: LeaseBackend) {}

  /**
   * Descriptor inherited by the native child on stdio fd 3 on POSIX.
   * @throws {Error} when accessed on a Windows named-pipe lease that has no POSIX fd.
   */
  get fd(): number {
    if (this.backend.fd === undefined) {
      throw new Error('desktop-operation: Windows named-pipe lease has no POSIX file descriptor')
    }
    return this.backend.fd
  }

  /** Named-pipe endpoint held on Windows, or undefined on POSIX. */
  get pipePath(): string | undefined {
    return this.backend.pipePath
  }

  /**
   * Release the lease idempotently. On POSIX the lock file stays on disk.
   * @returns when the underlying descriptor or pipe listener has closed.
   */
  async release(): Promise<void> {
    if (this.closed) return
    this.closed = true
    await this.backend.close()
  }
}

let cachedPosixFlock: ((fd: number) => Promise<void>) | undefined

async function loadPosixFlock(): Promise<(fd: number) => Promise<void>> {
  if (cachedPosixFlock !== undefined) return cachedPosixFlock
  const mod = await import('@deepseek-ai/node-addon-system/flock')
  cachedPosixFlock = mod.tryLockExclusive
  return cachedPosixFlock
}

/**
 * Bind an exclusive local IPC endpoint (`net.Server`) so concurrent listeners fail with `DesktopLeaseBusyError`.
 * On Windows, libuv binds `\\.\pipe\...` with `FILE_FLAG_FIRST_PIPE_INSTANCE`.
 * @param endpoint - Windows named-pipe path (or test IPC socket path).
 * @returns held {@link DesktopLease} wrapping the listening `net.Server`.
 * @throws {DesktopLeaseBusyError} when `endpoint` is already bound (`EADDRINUSE` or `EACCES`).
 */
export async function acquireEndpointLease(endpoint: string): Promise<DesktopLease> {
  const server: Server = createServer((socket) => {
    socket.destroy()
  })
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off('listening', onListening)
      if (isPipeContention(error)) {
        reject(new DesktopLeaseBusyError())
        return
      }
      reject(error)
    }
    const onListening = (): void => {
      server.off('error', onError)
      resolve()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(endpoint)
  })
  return new DesktopLease({
    fd: undefined,
    pipePath: endpoint,
    close: () => new Promise<void>((resolve) => {
      server.close(() => { resolve() })
    }),
  })
}

/**
 * Acquire the exclusive shared-desktop lease for `lockPath`.
 * On POSIX (`darwin`/`linux`), opens `lockPath`, takes a nonblocking exclusive `flock`, and verifies inode stability.
 * On Windows (`win32`), creates `lockPath`'s parent directory, touches `lockPath` without loading the POSIX addon,
 * and binds the exclusive named pipe `\\.\pipe\octopus-desktop-operation-<sha256(appDataDirectory)>`.
 * @param lockPath - absolute `<appDataDirectory>/agent-desktop.lock` path.
 * @param options - optional platform and endpoint override for cross-platform testing.
 * @returns the held {@link DesktopLease}.
 * @throws {DesktopLeaseBusyError} when another session or backend already holds the lease.
 * @throws {DesktopLeaseUnstableError} on POSIX when the inode changes before verification.
 */
export async function acquireDesktopLease(
  lockPath: string,
  options: {
    readonly platform?: NodeJS.Platform
    readonly windowsEndpointOverride?: string
  } = {},
): Promise<DesktopLease> {
  const platform = options.platform ?? process.platform
  const appDataDir = dirname(lockPath)
  await mkdir(appDataDir, { recursive: true, mode: 0o700 })

  if (platform === 'win32') {
    const marker = await open(lockPath, 'a+', 0o600)
    await marker.close()
    const endpoint = options.windowsEndpointOverride ?? windowsDesktopLeasePipePath(appDataDir)
    return acquireEndpointLease(endpoint)
  }

  const tryLockExclusive = await loadPosixFlock()
  const handle: FileHandle = await open(lockPath, 'a+', 0o600)
  try {
    try {
      await tryLockExclusive(handle.fd)
    } catch (error: unknown) {
      if (isLockContention(error)) throw new DesktopLeaseBusyError()
      throw error
    }
    const held = await handle.stat({ bigint: true })
    const current = await stat(lockPath, { bigint: true }).catch((error: unknown) => {
      if (errorCode(error) === 'ENOENT') return undefined
      throw error
    })
    if (current === undefined || current.ino !== held.ino || current.dev !== held.dev) {
      throw new DesktopLeaseUnstableError()
    }
    return new DesktopLease({
      fd: handle.fd,
      close: () => handle.close(),
    })
  } catch (error: unknown) {
    await handle.close()
    throw error
  }
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined
  return typeof error.code === 'string' ? error.code : undefined
}

function isLockContention(error: unknown): boolean {
  const code = errorCode(error)
  return code === 'EAGAIN' || code === 'EWOULDBLOCK'
}

function isPipeContention(error: unknown): boolean {
  const code = errorCode(error)
  return code === 'EADDRINUSE' || code === 'EACCES'
}
