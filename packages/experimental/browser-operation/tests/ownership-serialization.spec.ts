import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { chmod, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as HostPlugin from '../src/index.ts'
import { createTestHost, type TestHostFixture } from './harness.ts'

const hosts: TestHostFixture[] = []

afterEach(async () => {
  await Promise.all(hosts.splice(0).map(h => h.dispose()))
})

function createBarrier(): { promise: Promise<void>; resolve: () => void } {
  const { promise, resolve } = Promise.withResolvers<undefined>()
  return { promise, resolve: () => { resolve(undefined) } }
}

async function createFakeSlowServer(): Promise<{
  baseUrl: string
  waitForSlowHit: Promise<void>
  waitForFastHit: Promise<void>
  close: () => Promise<void>
}> {
  const slowHit = createBarrier()
  const fastHit = createBarrier()
  const sockets = new Set<import('node:net').Socket>()
  const server = createServer((req, res) => {
    if (req.url?.startsWith('/slow')) {
      slowHit.resolve()
      // Intentionally hold open until client/CLI aborts or closes.
      return
    }
    if (req.url?.startsWith('/fast')) {
      fastHit.resolve()
      res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' })
      res.end(JSON.stringify({ url: `http://127.0.0.1${req.url}`, title: 'Fast' }))
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' })
    res.end(JSON.stringify({ url: `http://127.0.0.1${req.url ?? '/'}`, title: 'Ok' }))
  })
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address() as { port: number }
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    waitForSlowHit: slowHit.promise,
    waitForFastHit: fastHit.promise,
    close: async () => {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>(resolve => server.close(() => { resolve() }))
    },
  }
}

async function createHttpBackedFakeCli(dir: string): Promise<{ cliPath: string; sha: string }> {
  const cliPath = join(dir, 'http-fake-cli.mjs')
  const cliSource = `#!/usr/bin/env node
const args = process.argv.slice(2)
const urlArg = args.find(a => a.startsWith('http://') || a.startsWith('https://'))
if (args.includes('open') && urlArg) {
  const res = await fetch(urlArg)
  const data = await res.json()
  process.stdout.write(JSON.stringify({ success: true, data }) + '\\n')
} else if (args.includes('session') && args.includes('info')) {
  process.stdout.write(JSON.stringify({ success: true, data: {} }) + '\\n')
} else {
  process.stdout.write(JSON.stringify({ success: true, data: {} }) + '\\n')
}
process.exit(0)
`
  await writeFile(cliPath, cliSource, 'utf8')
  await chmod(cliPath, 0o755)
  const sha = createHash('sha256').update(cliSource).digest('hex')
  return { cliPath, sha }
}

describe('browser-operation ownership verification and serialized cleanup', () => {
  it('queues operation B before A aborts and starts B only after A cleanup finishes (zero sleep sync)', async () => {
    const host = await createTestHost()
    hosts.push(host)
    const server = await createFakeSlowServer()
    const { cliPath, sha } = await createHttpBackedFakeCli(host.tempDir)

    const trace: string[] = []
    const cleanupEntered = createBarrier()
    const releaseCleanup = createBarrier()
    let gatedCleanupOnce = false

    try {
      const resolved = HostPlugin.resolveConfig({
        runtimeRoot: join(host.tempDir, 'runtime'),
        binaryPath: cliPath,
        expectedBinarySha256: sha,
        executablePath: process.execPath,
        actionTimeoutMs: 10_000,
      })

      const runner = HostPlugin.mountBrowserOperationHost(host.ctx, resolved, {
        observer: {
          async onCleanupStart() {
            trace.push('A:cleanup-start')
            if (!gatedCleanupOnce) {
              gatedCleanupOnce = true
              cleanupEntered.resolve()
              await releaseCleanup.promise
            }
          },
          onCleanupEnd() {
            trace.push('A:cleanup-end')
          },
        },
      })!

      const owner = await host.createAgent('serial-abort')
      const abortA = new AbortController()

      const opA = runner.navigate(owner.agent, abortA.signal, { url: `${server.baseUrl}/slow` }).then((res) => {
        trace.push(`A:settled:${res.code ?? 'OK'}`)
        return res
      })

      // Wait deterministically for A's child CLI to hit /slow (no sleep, no poll).
      await server.waitForSlowHit

      // Queue operation B BEFORE A aborts!
      let fastStartedEarly = false
      void server.waitForFastHit.then(() => {
        fastStartedEarly = true
        trace.push('B:http-hit')
      })
      const opB = runner.navigate(owner.agent, new AbortController().signal, {
        url: `${server.baseUrl}/fast`,
      }).then((res) => {
        trace.push('B:done')
        return res
      })

      abortA.abort(new Error('cancel A'))
      await cleanupEntered.promise

      // While A is held inside cleanup, B MUST NOT have started hitting /fast!
      await Promise.resolve()
      await Promise.resolve()
      expect(fastStartedEarly).toBe(false)
      expect(trace).toEqual(['A:cleanup-start'])

      releaseCleanup.resolve()
      const [resA, resB] = await Promise.all([opA, opB])
      expect(resA).toMatchObject({ ok: false, code: 'CANCELED' })
      expect(resB).toMatchObject({ ok: true, url: 'http://127.0.0.1/fast', title: 'Fast' })
      expect(trace).toEqual([
        'A:cleanup-start',
        'A:cleanup-end',
        'A:settled:CANCELED',
        'B:http-hit',
        'B:done',
      ])
    } finally {
      releaseCleanup.resolve()
      await server.close()
    }
  })

  it('queues operation B before A times out and starts B only after A cleanup finishes', async () => {
    const host = await createTestHost()
    hosts.push(host)
    const server = await createFakeSlowServer()
    const { cliPath, sha } = await createHttpBackedFakeCli(host.tempDir)

    const trace: string[] = []
    const cleanupEntered = createBarrier()
    const releaseCleanup = createBarrier()
    let gated = false

    try {
      const resolved = HostPlugin.resolveConfig({
        runtimeRoot: join(host.tempDir, 'runtime'),
        binaryPath: cliPath,
        expectedBinarySha256: sha,
        executablePath: process.execPath,
        actionTimeoutMs: 1500,
      })

      const runner = HostPlugin.mountBrowserOperationHost(host.ctx, resolved, {
        observer: {
          async onCleanupStart() {
            trace.push('A:cleanup-start')
            if (!gated) {
              gated = true
              cleanupEntered.resolve()
              await releaseCleanup.promise
            }
          },
          onCleanupEnd() {
            trace.push('A:cleanup-end')
          },
        },
      })!

      const owner = await host.createAgent('serial-timeout')
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      let opA: Promise<HostPlugin.BrowserToolResult>
      let opB: Promise<HostPlugin.BrowserToolResult>
      let fastStartedEarly = false
      try {
        opA = runner.navigate(owner.agent, new AbortController().signal, {
          url: `${server.baseUrl}/slow`,
        }).then((res) => {
          trace.push(`A:settled:${res.code ?? 'OK'}`)
          return res
        })

        await server.waitForSlowHit

        // Queue B BEFORE A's 1500ms timeout fires, then advance the fake timer deterministically.
        void server.waitForFastHit.then(() => {
          fastStartedEarly = true
          trace.push('B:http-hit')
        })
        opB = runner.navigate(owner.agent, new AbortController().signal, {
          url: `${server.baseUrl}/fast`,
        }).then((res) => {
          trace.push('B:done')
          return res
        })

        await vi.advanceTimersByTimeAsync(1500)
      } finally {
        vi.useRealTimers()
      }

      await cleanupEntered.promise
      await Promise.resolve()
      await Promise.resolve()
      expect(fastStartedEarly).toBe(false)
      expect(trace).toEqual(['A:cleanup-start'])

      releaseCleanup.resolve()
      const [resA, resB] = await Promise.all([opA, opB])
      expect(resA).toMatchObject({ ok: false, code: 'TIMEOUT' })
      expect(resB).toMatchObject({ ok: true, url: 'http://127.0.0.1/fast', title: 'Fast' })
      expect(trace).toEqual([
        'A:cleanup-start',
        'A:cleanup-end',
        'A:settled:TIMEOUT',
        'B:http-hit',
        'B:done',
      ])
    } finally {
      releaseCleanup.resolve()
      await server.close()
    }
  })

  it('refuses stale/reused PIDs, enforces exact argv token matching, and never recreates after unresolved cleanup', async () => {
    const innocent = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
    try {
      expect(innocent.pid).toBeDefined()
      const table = await HostPlugin.readProcessTable()
      const innocentRow = table.get(innocent.pid!)
      expect(innocentRow).toBeDefined()

      expect(() =>
        HostPlugin.verifyCandidateDaemonRow(
          innocent.pid!,
          table,
          '/opt/pinned/agent-browser-darwin-arm64',
          Date.now(),
        ),
      ).toThrow('does not match exact binary')

      const syntheticTable = new Map<number, HostPlugin.PsRow>([
        [
          innocent.pid!,
          {
            pid: innocent.pid!,
            ppid: 1,
            pgid: innocent.pid!,
            lstart: innocentRow!.lstart,
            birthEpochMs: Date.now() - 60_000,
            command: '/opt/pinned/agent-browser-darwin-arm64 daemon',
          },
        ],
      ])
      expect(() =>
        HostPlugin.verifyCandidateDaemonRow(
          innocent.pid!,
          syntheticTable,
          '/opt/pinned/agent-browser-darwin-arm64',
          Date.now(),
        ),
      ).toThrow('predates session open')

      const profileTable = new Map<number, HostPlugin.PsRow>([
        [
          9001,
          {
            pid: 9001,
            ppid: 1,
            pgid: 9001,
            lstart: innocentRow!.lstart,
            birthEpochMs: Date.now(),
            command: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=/tmp/prof2',
          },
        ],
        [
          9002,
          {
            pid: 9002,
            ppid: 1,
            pgid: 9002,
            lstart: innocentRow!.lstart,
            birthEpochMs: Date.now(),
            command: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=/tmp/prof --headless',
          },
        ],
      ])
      const matched = HostPlugin.verifyOwnedBrowserRows(profileTable, '/tmp/prof', Date.now(), new Map())
      expect(matched.map(m => m.pid)).toEqual([9002])

      const signaled: number[] = []
      await expect(
        HostPlugin.terminateVerifiedIdentities(
          [
            {
              pid: innocent.pid!,
              ppid: innocentRow!.ppid,
              pgid: innocentRow!.pgid,
              lstart: 'Thu Jan 1 00:00:00 1970',
              birthEpochMs: 0,
              role: 'browser',
              command: innocentRow!.command,
            },
          ],
          500,
          {
            readProcessTable: HostPlugin.readProcessTable,
            sendSignal(pid) {
              signaled.push(pid)
            },
          },
        ),
      ).rejects.toThrow('birth identity mismatch')
      expect(signaled).toEqual([])
      expect(innocent.exitCode).toBeNull()

      const zombieIdentity = matched[0]!
      const zombieSameBirth = new Map<number, HostPlugin.PsRow>([
        [
          zombieIdentity.pid,
          {
            pid: zombieIdentity.pid,
            ppid: zombieIdentity.ppid,
            pgid: zombieIdentity.pgid,
            stat: 'Z+',
            lstart: zombieIdentity.lstart,
            birthEpochMs: zombieIdentity.birthEpochMs,
            command: '<defunct>',
          },
        ],
      ])
      expect(HostPlugin.confirmLiveIdentityBeforeSignal(zombieIdentity, zombieSameBirth)).toBe(false)

      const defunctWrongBirth = new Map<number, HostPlugin.PsRow>([
        [
          zombieIdentity.pid,
          {
            pid: zombieIdentity.pid,
            ppid: zombieIdentity.ppid,
            pgid: zombieIdentity.pgid,
            stat: 'Z+',
            lstart: 'Thu Jan 1 00:00:00 1970',
            birthEpochMs: 0,
            command: '<defunct>',
          },
        ],
      ])
      expect(() => HostPlugin.confirmLiveIdentityBeforeSignal(zombieIdentity, defunctWrongBirth)).toThrow(
        'birth identity mismatch',
      )

      const kernelExitingSameComm = new Map<number, HostPlugin.PsRow>([
        [
          zombieIdentity.pid,
          {
            pid: zombieIdentity.pid,
            ppid: zombieIdentity.ppid,
            pgid: zombieIdentity.pgid,
            stat: 'U',
            lstart: zombieIdentity.lstart,
            birthEpochMs: zombieIdentity.birthEpochMs,
            command: '(Google Chrome)',
          },
        ],
      ])
      expect(HostPlugin.confirmLiveIdentityBeforeSignal(zombieIdentity, kernelExitingSameComm)).toBe(false)

      const kernelExitingDifferentComm = new Map<number, HostPlugin.PsRow>([
        [
          zombieIdentity.pid,
          {
            pid: zombieIdentity.pid,
            ppid: zombieIdentity.ppid,
            pgid: zombieIdentity.pgid,
            stat: 'U',
            lstart: zombieIdentity.lstart,
            birthEpochMs: zombieIdentity.birthEpochMs,
            command: '(unrelated-proc)',
          },
        ],
      ])
      expect(() => HostPlugin.confirmLiveIdentityBeforeSignal(zombieIdentity, kernelExitingDifferentComm)).toThrow(
        'birth identity mismatch',
      )
    } finally {
      innocent.kill('SIGKILL')
    }
  })

  it('retains cleanup failure state and blocks browser recreation until cleanup resolves', async () => {
    const host = await createTestHost()
    hosts.push(host)

    const cliPath = join(host.tempDir, 'noop-cli.mjs')
    const cliSource = '#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify({ success: true, data: { url: "http://127.0.0.1/", title: "Ok" } }) + "\\n")\n'
    await writeFile(cliPath, cliSource, 'utf8')
    await chmod(cliPath, 0o755)
    const sha = createHash('sha256').update(cliSource).digest('hex')

    let failReadTable = false
    const resolved = HostPlugin.resolveConfig({
      runtimeRoot: join(host.tempDir, 'runtime'),
      binaryPath: cliPath,
      expectedBinarySha256: sha,
      executablePath: process.execPath,
    })

    const runner = HostPlugin.mountBrowserOperationHost(host.ctx, resolved, {
      inspector: {
        async readProcessTable() {
          if (failReadTable) throw new Error('ps inspection unavailable')
          return new Map()
        },
        sendSignal() {},
      },
    })!

    const owner = await host.createAgent('retain-check')
    expect((await runner.navigate(owner.agent, new AbortController().signal, { url: 'http://127.0.0.1/' })).ok).toBe(true)

    failReadTable = true
    const failedClose = await runner.close(owner.agent, new AbortController().signal)
    expect(failedClose.ok).toBe(false)
    expect(failedClose.code).toBe('OWNERSHIP_ERROR')
    expect(runner.inspectOwnedProcesses(owner.agent)?.cleanupRetained).toBe(true)

    const blocked = await runner.navigate(owner.agent, new AbortController().signal, { url: 'http://127.0.0.1/' })
    expect(blocked.ok).toBe(false)
    expect(blocked.code).toBe('OWNERSHIP_ERROR')

    failReadTable = false
    const retryClose = await runner.close(owner.agent, new AbortController().signal)
    expect(retryClose.ok).toBe(true)
    expect(runner.inspectOwnedProcesses(owner.agent)?.cleanupRetained).toBe(false)
  })
})
