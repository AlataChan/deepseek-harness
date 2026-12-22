import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { acquireDesktopLease } from '../src/lease.ts'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..')
const BUILD_SCRIPT = join(REPO_ROOT, 'scripts/build-assist-helper.mjs')
const TWO_WINDOW_SWIFT = join(REPO_ROOT, 'packages/experimental/desktop-operation/tests/p0/two-window-fixture.swift')

const isMacArm64 = process.platform === 'darwin' && process.arch === 'arm64'

describe.runIf(isMacArm64)('octopus native assist helper and diagnostic fixture (macOS arm64)', () => {
  let buildDir = ''
  let helperBin = ''
  let diagBin = ''
  let manifestPath = ''
  let localesDir = ''
  const nodeBin = process.execPath

  afterAll(async () => {
    if (buildDir) {
      await rm(buildDir, { recursive: true, force: true })
    }
  })

  it('compiles helper and diagnostic fixture with embedded Info.plist, passes i18n checks, and verifies ad-hoc signature', async () => {
    buildDir = await mkdtemp(join(tmpdir(), 'octopus-assist-native-spec-'))
    const buildRes = spawnSync(process.execPath, [BUILD_SCRIPT, '--out', buildDir], {
      encoding: 'utf8',
      timeout: 60_000,
    })
    expect(buildRes.status, buildRes.stderr).toBe(0)
    expect(buildRes.stdout).toContain('build-assist-helper OK:')

    helperBin = join(buildDir, 'octopus-assist-helper')
    diagBin = join(buildDir, 'octopus-assist-diagnostic-fixture')
    manifestPath = join(buildDir, 'manifest.json')
    localesDir = join(buildDir, 'locales')

    const signHelper = spawnSync('/usr/bin/codesign', ['--force', '--sign', '-', '--timestamp=none', helperBin], { encoding: 'utf8' })
    expect(signHelper.status, signHelper.stderr).toBe(0)
    const signDiag = spawnSync('/usr/bin/codesign', ['--force', '--sign', '-', '--timestamp=none', diagBin], { encoding: 'utf8' })
    expect(signDiag.status, signDiag.stderr).toBe(0)

    const verify = spawnSync('/usr/bin/codesign', ['--verify', '--strict', helperBin], { encoding: 'utf8' })
    expect(verify.status, verify.stderr).toBe(0)

    const display = spawnSync('/usr/bin/codesign', ['--display', '--verbose=4', helperBin], { encoding: 'utf8' })
    expect(display.status).toBe(0)
    expect(display.stderr).toContain('Identifier=com.octopus.dsh.assist-helper')
    expect(display.stderr).toContain('Info.plist entries=')

    /* Also verify the disposable two-window macOS fixture compiles cleanly. */
    const twoWindowBin = join(buildDir, 'two-window-fixture')
    const compileFixture = spawnSync('swiftc', ['-O', TWO_WINDOW_SWIFT, '-o', twoWindowBin], {
      encoding: 'utf8',
      timeout: 60_000,
    })
    expect(compileFixture.status, compileFixture.stderr).toBe(0)
  }, 90_000)

  it('verifies self seal and manifest, and fails closed when a sealed locale dictionary is tampered', async () => {
    const okRes = spawnSync(helperBin, ['--verify-seal', '--signing-mode', 'internal-adhoc', '--manifest', manifestPath], { encoding: 'utf8' })
    expect(okRes.status, okRes.stdout).toBe(0)
    const parsedOk = JSON.parse(okRes.stdout)
    expect(parsedOk.ok).toBe(true)
    expect(parsedOk.selfIdentifier).toBe('com.octopus.dsh.assist-helper')
    expect(parsedOk.manifestOk).toBe(true)

    const tamperDir = await mkdtemp(join(tmpdir(), 'octopus-assist-tamper-'))
    try {
      const tamperLocales = join(tamperDir, 'locales')
      spawnSync('cp', ['-R', localesDir, tamperLocales])
      spawnSync('cp', [manifestPath, join(tamperDir, 'manifest.json')])
      await writeFile(join(tamperLocales, 'en.json'), '{"confirm.title":"TAMPERED"}\n')
      const badRes = spawnSync(helperBin, ['--verify-seal', '--signing-mode', 'internal-adhoc', '--manifest', join(tamperDir, 'manifest.json')], { encoding: 'utf8' })
      expect(badRes.status).toBe(1)
      const parsedBad = JSON.parse(badRes.stdout)
      expect(parsedBad.ok).toBe(false)
      expect(parsedBad.manifestOk).toBe(false)
    } finally {
      await rm(tamperDir, { recursive: true, force: true })
    }
  })

  it('runs non-prompting probe, mask-alignment self-test, and diagnostic input attribution suite', () => {
    const probeRes = spawnSync(helperBin, ['--probe', '--pid', String(process.pid)], { encoding: 'utf8' })
    expect(probeRes.status, probeRes.stderr).toBe(0)
    const probe = JSON.parse(probeRes.stdout)
    expect(probe.ok).toBe(true)
    expect(typeof probe.permissions.accessibility).toBe('boolean')
    expect(typeof probe.permissions.screenRecording).toBe('boolean')
    expect(typeof probe.permissions.inputMonitoring).toBe('boolean')
    expect(probe.macosCompat.arch).toBe('arm64')

    const maskRes = spawnSync(helperBin, ['--self-test-capture-mask'], { encoding: 'utf8' })
    expect(maskRes.status, maskRes.stderr).toBe(0)
    const mask = JSON.parse(maskRes.stdout)
    expect(mask.ok).toBe(true)
    expect(mask.maskAlignment.exposedPatternPixels).toBe(0)
    expect(mask.geometry.normalFits).toBe(true)
    expect(mask.geometry.tightFallback).toBe(true)

    const diagRes = spawnSync(diagBin, [], { encoding: 'utf8' })
    expect(diagRes.status, diagRes.stderr).toBe(0)
    const diag = JSON.parse(diagRes.stdout)
    expect(diag.ok).toBe(true)
    expect(diag.failed).toBe(0)
    expect(diag.executed).toBeGreaterThanOrEqual(15)
  })

  it('enforces READY-before-peer-check handshake, rejects synthetic Start, bad READY frames, and unlocked lease FDs', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'octopus-assist-serve-'))
    const lockPath = join(workDir, 'agent-desktop.lock')
    const workerScript = join(workDir, 'worker-probe.mjs')
    const shortReadyScript = join(workDir, 'worker-short-ready.mjs')

    /* Minimal worker that sends exact 32-byte READY frame, reads 32-byte secret from pipe, receives launch ticket, and sends stop. */
    await writeFile(workerScript, `
import { readFileSync, readSync, writeSync } from 'node:fs'
import { createHash } from 'node:crypto'

const sockFd = Number(process.env.OCTOPUS_ASSIST_SOCKET_FD)
const secretFd = Number(process.env.OCTOPUS_ASSIST_SECRET_FD)
const mode = process.env.TEST_WORKER_MODE || 'ok'

const ready = Buffer.alloc(32)
ready.write('OCTA', 0, 4, 'ascii')
ready.writeUInt32BE(mode === 'bad-version' ? 99 : 1, 4)
ready.writeBigUInt64BE(1n, 8)
ready.writeUInt32BE(0, 16)
writeSync(sockFd, mode === 'short' ? ready.subarray(0, 12) : ready)

if (mode !== 'ok') {
  process.exit(0)
}

const secret = Buffer.alloc(32)
let got = 0
while (got < 32) {
  const n = readSync(secretFd, secret, got, 32 - got, null)
  if (n <= 0) process.exit(21)
  got += n
}

function readExact(fd, len) {
  const buf = Buffer.alloc(len)
  let off = 0
  while (off < len) {
    const n = readSync(fd, buf, off, len - off, null)
    if (n <= 0) throw new Error('eof')
    off += n
  }
  return buf
}

function recvFrame(fd) {
  const hdr = readExact(fd, 18)
  const payloadLen = hdr.readUInt32BE(14)
  const payload = payloadLen > 0 ? readExact(fd, payloadLen) : Buffer.alloc(0)
  return { seq: hdr.readBigUInt64BE(4), type: hdr.readUInt16BE(12), payload }
}

function sendFrame(fd, seq, type, payloadBuf) {
  const hdr = Buffer.alloc(18)
  hdr.write('OCFR', 0, 4, 'ascii')
  hdr.writeBigUInt64BE(seq, 4)
  hdr.writeUInt16BE(type, 12)
  hdr.writeUInt32BE(payloadBuf.length, 14)
  writeSync(fd, hdr)
  if (payloadBuf.length > 0) writeSync(fd, payloadBuf)
}

const ticketFrame = recvFrame(sockFd)
const ticket = JSON.parse(ticketFrame.payload.toString('utf8'))
const expectedDigest = createHash('sha256').update(secret.toString('hex')).digest('hex')
if (ticket.channelAuthDigest !== expectedDigest) process.exit(22)

const stopReq = Buffer.from(JSON.stringify({ op: 'stop' }))
sendFrame(sockFd, 2n, 1, stopReq)
const stopResp = recvFrame(sockFd)
const parsed = JSON.parse(stopResp.payload.toString('utf8'))
if (!parsed.ok) process.exit(23)
process.exit(0)
`)

    await writeFile(shortReadyScript, 'process.exit(0)\n')

    const lease = await acquireDesktopLease(lockPath)
    try {
      const baseConfig = {
        signingMode: 'internal-adhoc',
        nodePath: nodeBin,
        workerEntry: workerScript,
        manifestPath,
        localesDir,
        locale: 'zh',
        canonicalLockPath: lockPath,
        leaseFd: 3,
        handshakeTimeoutMs: 2000,
        heartbeatMs: 750,
        heartbeatMissLimit: 3,
        shutdownGraceMs: 1500,
        axMessagingTimeoutMs: 1000,
        readbackTimeoutMs: 2000,
        inputQuietMs: 500,
        maxObservationNodes: 400,
        targetPid: process.pid,
        mode: 'guide',
        taskText: 'Check department field',
        appName: 'Training Fixture',
        imagePolicy: 'text-only',
        providerId: 'deepseek-official',
        modelId: 'deepseek-flash',
        endpointUrl: 'http://127.0.0.1:18080/v1/messages',
        adapterId: 'llm-deepseek',
        credentialRef: 'deepseek-official-api-key',
        routeDigest: createHash('sha256').update('test-route').digest('hex'),
        isLoopbackHttp: true,
        verifyAncestry: false,
      }

      const runHelperWithConfig = async (
        cfg: Record<string, unknown>,
        passLeaseFd = true,
      ): Promise<{ code: number; stdout: string; stderr: string }> => {
        const cfgFile = join(workDir, `cfg-${Math.random().toString(36).slice(2)}.json`)
        await writeFile(cfgFile, JSON.stringify(cfg))
        return await new Promise((res) => {
          const child = spawn(helperBin, ['--serve', cfgFile], {
            stdio: passLeaseFd ? ['ignore', 'pipe', 'pipe', lease.fd] : ['ignore', 'pipe', 'pipe'],
          })
          let stdout = ''
          let stderr = ''
          child.stdout?.on('data', (d) => { stdout += d.toString('utf8') })
          child.stderr?.on('data', (d) => { stderr += d.toString('utf8') })
          child.once('exit', code => res({ code: code ?? -1, stdout, stderr }))
        })
      }

      /* 1. Rejects synthetic Start (f41 != 0) before spawning worker. */
      const synStart = await runHelperWithConfig({
        ...baseConfig,
        testConfirmAttribution: { f41: 1234, f87: 9, f42: 0, f45: 0, isAxWithoutCgEvent: false, controlKind: 'start' },
      })
      expect(synStart.code).toBe(6)
      expect(JSON.parse(synStart.stdout).phase).toBe('confirm')

      /* 2. Rejects AX-without-CGEvent Start before spawning worker. */
      const axStart = await runHelperWithConfig({
        ...baseConfig,
        testConfirmAttribution: { f41: 0, f87: 9, f42: 0, f45: 0, isAxWithoutCgEvent: true, controlKind: 'start' },
      })
      expect(axStart.code).toBe(6)

      /* 3. Rejects missing/invalid lease FD before spawning worker. */
      const noLock = await runHelperWithConfig({
        ...baseConfig,
        leaseFd: 99,
        testConfirmAttribution: { f41: 0, f87: 9, f42: 0, f45: 0, isAxWithoutCgEvent: false, controlKind: 'start' },
      }, false)
      expect(noLock.code).toBe(2)

      /* 4. Rejects short READY frame during handshake (exit 10). */
      const shortRes = await runHelperWithConfig({
        ...baseConfig,
        workerEnvExtra: { TEST_WORKER_MODE: 'short' },
        testConfirmAttribution: { f41: 0, f87: 9, f42: 0, f45: 0, isAxWithoutCgEvent: false, controlKind: 'start' },
      })
      expect(shortRes.code).toBe(10)
      expect(JSON.parse(shortRes.stdout).phase).toBe('handshake')

      /* 5. Rejects incompatible protocol version in READY frame (exit 10). */
      const badVer = await runHelperWithConfig({
        ...baseConfig,
        workerEnvExtra: { TEST_WORKER_MODE: 'bad-version' },
        testConfirmAttribution: { f41: 0, f87: 9, f42: 0, f45: 0, isAxWithoutCgEvent: false, controlKind: 'start' },
      })
      expect(badVer.code).toBe(10)

      /* 6. Check whether current Node binary is upstream-signed (non-ad-hoc with TeamIdentifier). */
      const nodeCs = spawnSync('/usr/bin/codesign', ['--display', '--verbose=4', nodeBin], { encoding: 'utf8' })
      const hasTeamId = /TeamIdentifier=[A-Z0-9]{10}/.test(nodeCs.stderr)
      if (hasTeamId) {
        const okServe = await runHelperWithConfig({
          ...baseConfig,
          testConfirmAttribution: { f41: 0, f87: 9, f42: 0, f45: 0, isAxWithoutCgEvent: false, controlKind: 'start' },
        })
        expect(okServe.code, okServe.stdout + okServe.stderr).toBe(0)
        expect(JSON.parse(okServe.stdout).phase).toBe('terminated')
      }
    } finally {
      await lease.release()
      /* Verify unlocked FD is also rejected. */
      const unlockedHandle = await open(lockPath, 'r')
      try {
        const cfgFile = join(workDir, 'cfg-unlocked.json')
        await writeFile(cfgFile, JSON.stringify({
          signingMode: 'internal-adhoc',
          nodePath: nodeBin,
          workerEntry: shortReadyScript,
          manifestPath,
          localesDir,
          locale: 'en',
          canonicalLockPath: lockPath,
          leaseFd: 3,
          handshakeTimeoutMs: 2000,
          heartbeatMs: 750,
          heartbeatMissLimit: 3,
          shutdownGraceMs: 1500,
          axMessagingTimeoutMs: 1000,
          readbackTimeoutMs: 2000,
          inputQuietMs: 500,
          maxObservationNodes: 400,
          targetPid: process.pid,
          mode: 'guide',
          taskText: 'test',
          appName: 'test',
          imagePolicy: 'text-only',
          providerId: 'deepseek-official',
          modelId: 'deepseek-flash',
          endpointUrl: 'http://127.0.0.1:18080/v1/messages',
          adapterId: 'llm-deepseek',
          credentialRef: 'deepseek-official-api-key',
          routeDigest: 'abc',
          isLoopbackHttp: true,
          verifyAncestry: false,
        }))
        const unlockedCode = await new Promise<number>((res) => {
          const child = spawn(helperBin, ['--serve', cfgFile], {
            stdio: ['ignore', 'pipe', 'pipe', unlockedHandle.fd],
          })
          child.once('exit', code => res(code ?? -1))
        })
        expect(unlockedCode).toBe(2)
      } finally {
        await unlockedHandle.close()
        await rm(workDir, { recursive: true, force: true })
      }
    }
  }, 60_000)
})
