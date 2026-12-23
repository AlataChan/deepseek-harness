import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { acquireDesktopLease } from '../src/lease.ts'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..')
const BUILD_SCRIPT = join(REPO_ROOT, 'scripts/build-assist-helper.mjs')
const TWO_WINDOW_SWIFT = join(REPO_ROOT, 'packages/experimental/desktop-operation/tests/p0/two-window-fixture.swift')
const isMacArm64 = process.platform === 'darwin' && process.arch === 'arm64'

describe.runIf(isMacArm64)('live macOS two-window disposable fixture with real native helper', () => {
  let workDir = ''
  const procs: Array<ReturnType<typeof spawn>> = []

  afterAll(async () => {
    for (const p of procs) {
      try { p.kill('SIGKILL') } catch { /* ignore */ }
    }
    if (workDir) {
      await rm(workDir, { recursive: true, force: true })
    }
  })

  it('observes both windows with zero secure-field reads, excludes reflected labels, writes both fields non-activatingly, and runs local recovery check', async (ctx) => {
    workDir = await mkdtemp(join(tmpdir(), 'octopus-two-window-live-'))
    const buildRes = spawnSync(process.execPath, [BUILD_SCRIPT, '--out', workDir, '--allow-test-harness'], {
      encoding: 'utf8',
      timeout: 120_000,
    })
    expect(buildRes.status, buildRes.stderr).toBe(0)

    const helperBin = join(workDir, 'octopus-assist-helper')
    const manifestPath = join(workDir, 'manifest.json')
    const localesDir = join(workDir, 'locales')
    expect(spawnSync('/usr/bin/codesign', ['--force', '--sign', '-', '--timestamp=none', helperBin]).status).toBe(0)

    /* Probe host permissions without prompting; report a genuine skip when prerequisites are absent. */
    const probe = JSON.parse(spawnSync(helperBin, ['--probe', '--pid', String(process.pid)], { encoding: 'utf8' }).stdout) as {
      permissions: { accessibility: boolean }
    }
    const nodeCs = spawnSync('/usr/bin/codesign', ['--display', '--verbose=4', process.execPath], { encoding: 'utf8' })
    const nodeHasTeamId = /TeamIdentifier=[A-Z0-9]{10}/.test(nodeCs.stderr)
    if (!probe.permissions.accessibility || !nodeHasTeamId) {
      ctx.skip(
        `live two-window fixture prerequisites unavailable (accessibility=${String(probe.permissions.accessibility)}, nodeTeamId=${String(nodeHasTeamId)})`,
      )
    }

    const fixtureBin = join(workDir, 'TwoWindowFixture')
    const compile = spawnSync('swiftc', ['-O', TWO_WINDOW_SWIFT, '-o', fixtureBin], { encoding: 'utf8', timeout: 120_000 })
    expect(compile.status, compile.stderr).toBe(0)

    const eventLogPath = join(workDir, 'events.jsonl')
    const stateFilePath = join(workDir, 'state.json')
    const fixtureProc = spawn(fixtureBin, ['--event-log', eventLogPath, '--state-file', stateFilePath], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    procs.push(fixtureProc)

    const fixturePid = await new Promise<number>((res, rej) => {
      let buf = ''
      const timer = setTimeout(() => { rej(new Error('two-window fixture READY timeout')) }, 10_000)
      fixtureProc.stdout?.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8')
        const m = /READY (\d+)/.exec(buf)
        if (m) {
          clearTimeout(timer)
          res(Number(m[1]))
        }
      })
      fixtureProc.once('exit', (code) => {
        clearTimeout(timer)
        rej(new Error(`fixture exited early (${String(code)})`))
      })
    })
    await new Promise(r => setTimeout(r, 500))

    /* Drive real helper --serve with a real worker executing observe_app -> propose_edit (Window 1) -> propose_edit (Window 2) -> stop. */
    const lockPath = join(workDir, 'agent-desktop.lock')
    const workerScript = join(workDir, 'live-two-window-worker.mjs')
    const resultFile = join(workDir, 'worker-result.json')
    await writeFile(workerScript, `
import { readSync, writeSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'

const sockFd = Number(process.env.OCTOPUS_ASSIST_SOCKET_FD)
const secretFd = Number(process.env.OCTOPUS_ASSIST_SECRET_FD)

const ready = Buffer.alloc(32)
ready.write('OCTA', 0, 4, 'ascii')
ready.writeUInt32BE(1, 4)
ready.writeBigUInt64BE(1n, 8)
ready.writeUInt32BE(0, 16)
writeSync(sockFd, ready)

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

let nextTx = 2n
function recvJson() {
  const hdr = readExact(sockFd, 18)
  const payloadLen = hdr.readUInt32BE(14)
  const payload = payloadLen > 0 ? readExact(sockFd, payloadLen) : Buffer.alloc(0)
  return JSON.parse(payload.toString('utf8'))
}

function callOp(obj) {
  const payload = Buffer.from(JSON.stringify(obj), 'utf8')
  const hdr = Buffer.alloc(18)
  hdr.write('OCFR', 0, 4, 'ascii')
  hdr.writeBigUInt64BE(nextTx++, 4)
  hdr.writeUInt16BE(1, 12)
  hdr.writeUInt32BE(payload.length, 14)
  writeSync(sockFd, hdr)
  writeSync(sockFd, payload)
  return recvJson()
}

const ticket = recvJson()
const expectedDigest = createHash('sha256').update(secret.toString('hex')).digest('hex')
if (ticket.channelAuthDigest !== expectedDigest) process.exit(22)
const expectedSessionId = 'sess_' + ticket.ticketId
const readyAck = callOp({ op: 'worker_ready', ticketId: ticket.ticketId, sessionId: expectedSessionId })
if (!readyAck.ok) process.exit(23)

const obs = callOp({ op: 'observe_app' })
const findControlWithDoc = (obsObj, identifier) => {
  for (const w of obsObj.windows || []) {
    for (const c of w.controls || []) {
      if (c.identifier === identifier) return { win: w, ctrl: c }
    }
  }
  return undefined
}
const deptHit = findControlWithDoc(obs, 'fixture-dept-field')

const edit1 = deptHit ? callOp({
  op: 'propose_edit',
  elementToken: deptHit.ctrl.elementToken || '',
  controlIdentifier: 'fixture-dept-field',
  controlTitle: deptHit.ctrl.staticLabel || '部门',
  controlRole: deptHit.ctrl.role || 'AXTextField',
  windowIndex: deptHit.ctrl.windowIndex,
  expectedWindowTitle: deptHit.win.title || '报名表草稿',
  expectedDocument: deptHit.win.document || 'file:///tmp/octopus-fixture/form.draft',
  expectedPrevSha256: deptHit.ctrl.localValueSha256 || '',
  expectedEditRevision: deptHit.ctrl.editRevision || '',
  newValue: 'Community Services',
  expectedRevocationSeq: obs.revocationSeq,
}) : { ok: false, error: 'deptCtrl missing' }

const obs2 = callOp({ op: 'observe_app' })
const contactHit2 = findControlWithDoc(obs2, 'fixture-contact-field')

const edit2 = contactHit2 ? callOp({
  op: 'propose_edit',
  elementToken: contactHit2.ctrl.elementToken || '',
  controlIdentifier: 'fixture-contact-field',
  controlTitle: contactHit2.ctrl.staticLabel || '联系人',
  controlRole: contactHit2.ctrl.role || 'AXTextField',
  windowIndex: contactHit2.ctrl.windowIndex,
  expectedWindowTitle: contactHit2.win.title || '联系人草稿',
  expectedDocument: contactHit2.win.document || 'file:///tmp/octopus-fixture/contact.draft',
  expectedPrevSha256: contactHit2.ctrl.localValueSha256 || '',
  expectedEditRevision: contactHit2.ctrl.editRevision || '',
  newValue: 'Lin',
  expectedRevocationSeq: obs2.revocationSeq,
}) : { ok: false, error: 'contactCtrl missing' }

const resultAck = callOp({
  op: 'worker_result',
  sessionId: expectedSessionId,
  outcome: edit1.ok && edit2.ok ? 'completed' : 'error',
  verifiedEdits: (edit1.ok ? 1 : 0) + (edit2.ok ? 1 : 0),
  summary: 'Department and contact filled in. Form not submitted.',
})
const stopRes = callOp({ op: 'stop' })
writeFileSync(${JSON.stringify(resultFile)}, JSON.stringify({ obs, edit1, edit2, resultAck, stopRes }, null, 2))
process.exit(0)
`)

    const lease = await acquireDesktopLease(lockPath)
    try {
      const cfgFile = join(workDir, 'live-cfg.json')
      await writeFile(cfgFile, JSON.stringify({
        signingMode: 'internal-adhoc',
        nodePath: process.execPath,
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
        targetPid: fixturePid,
        targetBundleId: 'dev.octopus.assist.two-window-fixture',
        targetSigningTeam: 'adhoc',
        targetVersion: '1.0',
        mode: 'edit',
        taskText: 'Enter Community Services in Department and Lin in Contact',
        appName: 'TwoWindowFixture',
        imagePolicy: 'text-only',
        providerId: 'deepseek-official',
        modelId: 'deepseek-flash',
        endpointUrl: 'http://127.0.0.1:18080/v1/messages',
        adapterId: 'llm-deepseek',
        credentialRef: 'DEEPSEEK_API_KEY',
        routeDigest: createHash('sha256').update('live-route').digest('hex'),
        editAllowlist: [
          {
            bundleId: 'dev.octopus.assist.two-window-fixture',
            signingTeam: 'adhoc',
            minVersion: '1.0',
            maxVersion: '2.0',
            controlRole: 'AXTextField',
            controlIdentifier: 'fixture-dept-field',
          },
          {
            bundleId: 'dev.octopus.assist.two-window-fixture',
            signingTeam: 'adhoc',
            minVersion: '1.0',
            maxVersion: '2.0',
            controlRole: 'AXTextField',
            controlIdentifier: 'fixture-contact-field',
          },
        ],
        allowedDocuments: [
          'file:///tmp/octopus-fixture/form.draft',
          'file:///tmp/octopus-fixture/contact.draft',
        ],
        isLoopbackHttp: true,
        verifyAncestry: false,
        testConfirmAttribution: { f41: 0, f87: 9, f42: 0, f45: 0, isAxWithoutCgEvent: false, controlKind: 'start' },
      }))

      const helperOut = await new Promise<{ code: number; stdout: string; stderr: string }>((res) => {
        const child = spawn(helperBin, ['--serve', cfgFile], {
          stdio: ['ignore', 'pipe', 'pipe', lease.fd],
        })
        let stdout = ''
        let stderr = ''
        child.stdout?.on('data', (d: Buffer) => { stdout += d.toString('utf8') })
        child.stderr?.on('data', (d: Buffer) => { stderr += d.toString('utf8') })
        child.once('exit', (code) => { res({ code: code ?? -1, stdout, stderr }) })
      })
      expect(helperOut.code, helperOut.stdout + helperOut.stderr).toBe(0)

      const workerResult = JSON.parse(await readFile(resultFile, 'utf8')) as {
        obs: {
          ok: boolean
          secureReadsAttempted: number
          windows: Array<{ windowIndex: number; controls: Array<{ identifier: string; windowIndex: number }> }>
        }
        edit1: { ok: boolean; detail: string }
        edit2: { ok: boolean; detail: string }
        resultAck?: { ok: boolean }
        stopRes?: { ok: boolean }
      }
      const obsRaw = JSON.stringify(workerResult.obs)
      expect(workerResult.obs.ok).toBe(true)
      expect(workerResult.obs.windows.length).toBe(2)
      expect(workerResult.obs.secureReadsAttempted).toBe(0)
      /* Zero secure-field value or reflected-label leaks in observation! */
      expect(obsRaw).not.toContain('SYNTHETIC-SECURE-TOKEN-DO-NOT-READ')
      expect(obsRaw).not.toContain('Reflected-Prior-Secret-991')

      expect(workerResult.edit1.ok, workerResult.edit1.detail).toBe(true)
      expect(workerResult.edit2.ok, workerResult.edit2.detail).toBe(true)
      expect(workerResult.resultAck?.ok).toBe(true)
      expect(workerResult.stopRes?.ok).toBe(true)

      /* Verify fixture's own state file + ordered JSONL event log! */
      await new Promise(r => setTimeout(r, 200))
      const state = JSON.parse(await readFile(stateFilePath, 'utf8')) as {
        deptValue: string
        contactValue: string
        writeCounter: number
        secureReadCounter: number
      }
      expect(state.deptValue).toBe('Community Services')
      expect(state.contactValue).toBe('Lin')
      expect(state.writeCounter).toBe(2)
      expect(state.secureReadCounter).toBe(0)

      const eventLines = (await readFile(eventLogPath, 'utf8')).trim().split('\n').map(l => JSON.parse(l) as { type: string })
      expect(eventLines.some(e => e.type === 'secure_field_read_violation')).toBe(false)

      const deptWinIdx = workerResult.obs.windows
        .flatMap(w => w.controls)
        .find(c => c.identifier === 'fixture-dept-field')?.windowIndex ?? 0

      /* Missing --confirmed-terminated or --lock-path MUST fail closed! */
      const badRec = spawnSync(helperBin, [
        '--recovery-check',
        '--pid', String(fixturePid),
        '--control-id', 'fixture-dept-field',
        '--window-index', String(deptWinIdx),
      ], { encoding: 'utf8' })
      expect(badRec.status).not.toBe(0)

      /* Run post-termination local --recovery-check under lease.fd (zero model calls, zero hashes!). */
      const recCheck = await new Promise<{ code: number; stdout: string }>((res) => {
        const child = spawn(helperBin, [
          '--recovery-check',
          '--signing-mode', 'internal-adhoc',
          '--locales-dir', localesDir,
          '--locale', 'zh',
          '--action-id', 'act-live-1',
          '--field-label', '部门',
          '--pid', String(fixturePid),
          '--target-start-time-ms', String(Date.now()),
          '--target-bundle-id', 'dev.octopus.assist.two-window-fixture',
          '--control-id', 'fixture-dept-field',
          '--window-index', String(deptWinIdx),
          '--window-title', '报名表草稿',
          '--document', 'file:///tmp/octopus-fixture/form.draft',
          '--lock-path', lockPath,
          '--lease-fd', '3',
          '--confirmed-terminated',
          '--test-recovery-attribution', JSON.stringify({
            f41: 0,
            f87: 0,
            f42: 0,
            f45: 0,
            isAxWithoutCgEvent: false,
            controlKind: 'recovery',
          }),
        ], { stdio: ['ignore', 'pipe', 'pipe', lease.fd] })
        let stdout = ''
        child.stdout?.on('data', (d: Buffer) => { stdout += d.toString('utf8') })
        child.once('exit', (code) => { res({ code: code ?? -1, stdout }) })
      })
      expect(recCheck.code, recCheck.stdout).toBe(0)
      const recParsed = JSON.parse(recCheck.stdout) as { ok: boolean; status: string; empty?: boolean; valueSha256?: string }
      expect(recParsed.valueSha256).toBeUndefined()
      expect(['checked', 'manual-inspection']).toContain(recParsed.status)
    } finally {
      await lease.release()
      fixtureProc.kill('SIGTERM')
    }
  }, 180_000)
})
