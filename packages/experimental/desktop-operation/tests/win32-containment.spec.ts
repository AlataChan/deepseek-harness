/**
 * Windows native Job-object containment and cross-platform Rust metadata verification.
 *
 * - On all platforms: runs `buildDesktopWin32Launcher({ checkOnly: true })` so any syntax,
 *   type, or `#![deny(warnings)]` regression in `win32-launcher/main.rs` fails fast.
 * - On `win32-x64`: compiles `desktop-operation-win32-launcher.exe` and proves:
 *   1. Named-pipe + `LockFileEx` mutual exclusion (`SHARED_DESKTOP_LEASE_HELD`, exit `2`).
 *   2. `CREATE_SUSPENDED` terminate+reap before `ResumeThread` when Job setup (`DSH_WIN32_LAUNCHER_FAIL_JOB=1`)
 *      or Job assignment (`DSH_WIN32_LAUNCHER_FAIL_ASSIGN=1`) fails (child never executes).
 *   3. Graceful `--stop-pipe` teardown killing child + grandchild and releasing the lease.
 *   4. Forced `TerminateProcess` (`supervisor.kill()`) of the supervisor while both child and grandchild
 *      processes are running inside the Job, verifying both exit and the lease becomes re-acquirable.
 */
import { spawn, spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { buildDesktopWin32Launcher } from '../../../../scripts/build-desktop-win32-launcher.mjs'
import { acquireDesktopLease, DesktopLeaseBusyError, SHARED_DESKTOP_LEASE_HELD } from '../src/lease.ts'
import { startSupervisor } from '../src/supervisor.ts'

const supervisorPath = fileURLToPath(new URL('../src/supervisor.ts', import.meta.url))
const tempDirs: string[] = []

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

describe('desktop-operation Win32 Job containment launcher', () => {
  it('passes rustc #![deny(warnings)] metadata check on the active host', () => {
    const checked = buildDesktopWin32Launcher({ checkOnly: true })
    expect(checked.bytes).toBeGreaterThan(0)
  })

  describe.skipIf(process.platform !== 'win32')('native win32-x64 runtime containment', () => {
    it('terminates suspended children on Job failure, enforces pipe+LockFileEx exclusion, and kills child+grandchild on forced supervisor kill', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'cua-win32-native-'))
      tempDirs.push(dir)
      const launcherExe = join(dir, 'desktop-operation-win32-launcher.exe')
      const built = buildDesktopWin32Launcher({ output: launcherExe })
      expect(built.bytes).toBeGreaterThan(1024)

      const lockFile = join(dir, 'agent-desktop.lock')
      const homeDir = join(dir, 'cua-home')

      // 1. DSH_WIN32_LAUNCHER_FAIL_ASSIGN=1: child is spawned CREATE_SUSPENDED and terminated+reaped BEFORE ResumeThread!
      const neverRunMarker = join(dir, 'should-never-exist.txt')
      const neverRunScript = join(dir, 'never-run.mjs')
      await writeFile(
        neverRunScript,
        `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(neverRunMarker)}, 'ran');\n`,
      )
      const failAssign = spawnSync(
        launcherExe,
        [
          '--parent-pid',
          String(process.pid),
          '--lock-file',
          lockFile,
          '--stop-pipe',
          '',
          '--',
          process.execPath,
          neverRunScript,
        ],
        {
          env: { ...process.env, DSH_WIN32_LAUNCHER_FAIL_ASSIGN: '1' },
          encoding: 'utf8',
          windowsHide: true,
        },
      )
      expect(failAssign.status).toBe(1)
      expect(failAssign.stderr).toContain('AssignProcessToJobObject failed before ResumeThread')
      await expect(stat(neverRunMarker)).rejects.toMatchObject({ code: 'ENOENT' })

      // 2. DSH_WIN32_LAUNCHER_FAIL_JOB=1: aborts cleanly before spawn and releases LockFileEx.
      const failJob = spawnSync(
        launcherExe,
        [
          '--parent-pid',
          String(process.pid),
          '--lock-file',
          lockFile,
          '--stop-pipe',
          '',
          '--',
          process.execPath,
          neverRunScript,
        ],
        {
          env: { ...process.env, DSH_WIN32_LAUNCHER_FAIL_JOB: '1' },
          encoding: 'utf8',
          windowsHide: true,
        },
      )
      expect(failJob.status).toBe(1)
      await expect(stat(neverRunMarker)).rejects.toMatchObject({ code: 'ENOENT' })

      // 3. Tree script spawning a grandchild process and recording both PIDs.
      const pidsFile = join(dir, 'tree-pids.json')
      const treeScript = join(dir, 'tree-child.mjs')
      await writeFile(
        treeScript,
        [
          'import { spawn } from \'node:child_process\'',
          'import { writeFileSync } from \'node:fs\'',
          'const grand = spawn(process.execPath, [\'-e\', \'setInterval(() => {}, 10000)\'], { stdio: \'ignore\', windowsHide: true })',
          `writeFileSync(${JSON.stringify(pidsFile)}, JSON.stringify({ childPid: process.pid, grandchildPid: grand.pid }))`,
          'setInterval(() => {}, 10000)',
          '',
        ].join('\n'),
      )

      // 3a. Graceful stop via startSupervisor + --stop-pipe kills child + grandchild and frees lease.
      const firstSup = await startSupervisor({
        platform: 'win32',
        arch: 'x64',
        backend: 'cua-driver',
        home: homeDir,
        lockPath: lockFile,
        binary: process.execPath,
        helper: '',
        win32Launcher: launcherExe,
        args: [treeScript],
        stdio: 'ignore',
      })
      await expect.poll(async () => stat(pidsFile).then(() => true, () => false), { timeout: 10_000 }).toBe(true)
      const firstTree = JSON.parse(await readFile(pidsFile, 'utf8')) as { childPid: number; grandchildPid: number }
      expect(isPidAlive(firstTree.childPid)).toBe(true)
      expect(isPidAlive(firstTree.grandchildPid)).toBe(true)

      // Named-pipe contention rejects a second supervisor with exit code 2 and SHARED_DESKTOP_LEASE_HELD!
      const busyStderr: string[] = []
      const secondSup = await startSupervisor({
        platform: 'win32',
        arch: 'x64',
        backend: 'cua-driver',
        home: homeDir,
        lockPath: lockFile,
        binary: process.execPath,
        helper: '',
        win32Launcher: launcherExe,
        args: ['-e', 'process.exit(0)'],
        stdio: 'ignore',
        stderr: { write: (chunk) => { busyStderr.push(chunk) } },
      })
      expect(await secondSup.exited).toBe(2)
      expect(busyStderr.join('')).toBe(`${SHARED_DESKTOP_LEASE_HELD}\n`)

      await firstSup.stop()
      expect(await firstSup.exited).toBe(0)
      await expect.poll(() => isPidAlive(firstTree.childPid), { timeout: 5_000 }).toBe(false)
      await expect.poll(() => isPidAlive(firstTree.grandchildPid), { timeout: 5_000 }).toBe(false)

      // 4. Forced TerminateProcess (kill) of out-of-process supervisor.ts kills BOTH child and grandchild and frees lease!
      await rm(pidsFile, { force: true })
      const supProc = spawn(
        process.execPath,
        [
          '--import',
          'tsx/esm',
          supervisorPath,
          '--backend',
          'cua-driver',
          '--lock',
          lockFile,
          '--binary',
          process.execPath,
          '--win32-launcher',
          launcherExe,
          '--',
          treeScript,
        ],
        {
          env: { ...process.env, CUA_DRIVER_RS_HOME: homeDir },
          stdio: 'ignore',
          windowsHide: true,
        },
      )
      await expect.poll(async () => stat(pidsFile).then(() => true, () => false), { timeout: 10_000 }).toBe(true)
      const killTree = JSON.parse(await readFile(pidsFile, 'utf8')) as { childPid: number; grandchildPid: number }
      expect(isPidAlive(killTree.childPid)).toBe(true)
      expect(isPidAlive(killTree.grandchildPid)).toBe(true)
      await expect(acquireDesktopLease(lockFile)).rejects.toBeInstanceOf(DesktopLeaseBusyError)

      // Abruptly terminate supervisor (TerminateProcess on Windows)!
      supProc.kill('SIGKILL')
      await new Promise<void>((resolve) => { supProc.once('exit', () => { resolve() }) })

      await expect.poll(() => isPidAlive(killTree.childPid), { timeout: 10_000 }).toBe(false)
      await expect.poll(() => isPidAlive(killTree.grandchildPid), { timeout: 10_000 }).toBe(false)

      // Lease is immediately re-acquirable by the next session!
      await expect.poll(async () => {
        try {
          const reacquired = await acquireDesktopLease(lockFile)
          await reacquired.release()
          return true
        } catch {
          return false
        }
      }, { timeout: 5_000 }).toBe(true)
    }, 45_000)
  })
})
