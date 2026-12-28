import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, open, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { acquireDesktopLease, acquireDesktopLeaseSet } from '../src/lease.ts'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..')
const BUILD_SCRIPT = join(REPO_ROOT, 'scripts/build-assist-helper.mjs')
const TWO_WINDOW_SWIFT = join(REPO_ROOT, 'packages/experimental/desktop-operation/tests/p0/two-window-fixture.swift')

const isMacArm64 = process.platform === 'darwin' && process.arch === 'arm64'

describe.runIf(isMacArm64)('octopus native assist helper and diagnostic fixture (macOS arm64)', () => {
  let prodDir = ''
  let harnessDir = ''
  let prodHelperBin = ''
  let helperBin = ''
  let diagBin = ''
  let manifestPath = ''
  let localesDir = ''
  const nodeBin = process.execPath

  afterAll(async () => {
    if (prodDir) await rm(prodDir, { recursive: true, force: true })
    if (harnessDir) await rm(harnessDir, { recursive: true, force: true })
  })

  it('compiles production helper (without test hooks) and test-harness helper, verifies embedded Info.plist and ad-hoc signature', async () => {
    prodDir = await mkdtemp(join(tmpdir(), 'octopus-assist-prod-spec-'))
    const prodRes = spawnSync(process.execPath, [BUILD_SCRIPT, '--out', prodDir], {
      encoding: 'utf8',
      timeout: 300_000,
    })
    expect(prodRes.status, prodRes.stderr).toBe(0)
    expect(prodRes.stdout).toContain('build-assist-helper OK:')
    prodHelperBin = join(prodDir, 'octopus-assist-helper')
    diagBin = join(prodDir, 'octopus-assist-diagnostic-fixture')
    expect(spawnSync('/usr/bin/codesign', ['--force', '--sign', '-', '--timestamp=none', prodHelperBin]).status).toBe(0)
    expect(spawnSync('/usr/bin/codesign', ['--force', '--sign', '-', '--timestamp=none', diagBin]).status).toBe(0)

    const verify = spawnSync('/usr/bin/codesign', ['--verify', '--strict', prodHelperBin], { encoding: 'utf8' })
    expect(verify.status, verify.stderr).toBe(0)
    const display = spawnSync('/usr/bin/codesign', ['--display', '--verbose=4', prodHelperBin], { encoding: 'utf8' })
    expect(display.status).toBe(0)
    expect(display.stderr).toContain('Identifier=com.octopus.dsh.assist-helper')
    expect(display.stderr).toContain('Info.plist entries=')

    /* Also compile test-harness build explicitly for headless fixture tests. */
    harnessDir = await mkdtemp(join(tmpdir(), 'octopus-assist-harness-spec-'))
    const harnessRes = spawnSync(process.execPath, [BUILD_SCRIPT, '--out', harnessDir, '--allow-test-harness'], {
      encoding: 'utf8',
      timeout: 300_000,
    })
    expect(harnessRes.status, harnessRes.stderr).toBe(0)
    helperBin = join(harnessDir, 'octopus-assist-helper')
    manifestPath = join(harnessDir, 'manifest.json')
    localesDir = join(harnessDir, 'locales')
    expect(spawnSync('/usr/bin/codesign', ['--force', '--sign', '-', '--timestamp=none', helperBin]).status).toBe(0)

    /* Verify disposable two-window macOS fixture compiles cleanly. */
    const twoWindowBin = join(harnessDir, 'two-window-fixture')
    const compileFixture = spawnSync('swiftc', ['-O', TWO_WINDOW_SWIFT, '-o', twoWindowBin], {
      encoding: 'utf8',
      timeout: 120_000,
    })
    expect(compileFixture.status, compileFixture.stderr).toBe(0)
  }, 660_000)

  it('verifies self seal and complete 2-locale manifest, and rejects tampered or 1-locale partial manifests', async () => {
    const okRes = spawnSync(prodHelperBin, ['--verify-seal', '--signing-mode', 'internal-adhoc', '--manifest', join(prodDir, 'manifest.json')], { encoding: 'utf8' })
    expect(okRes.status, okRes.stdout).toBe(0)
    const parsedOk = JSON.parse(okRes.stdout) as { ok: boolean; selfIdentifier: string; manifestOk: boolean }
    expect(parsedOk.ok).toBe(true)
    expect(parsedOk.selfIdentifier).toBe('com.octopus.dsh.assist-helper')
    expect(parsedOk.manifestOk).toBe(true)

    const tamperDir = await mkdtemp(join(tmpdir(), 'octopus-assist-tamper-'))
    try {
      const tamperLocales = join(tamperDir, 'locales')
      spawnSync('cp', ['-R', localesDir, tamperLocales])
      spawnSync('cp', [manifestPath, join(tamperDir, 'manifest.json')])
      await writeFile(join(tamperLocales, 'en.json'), '{"confirm.title":"TAMPERED"}\n')
      const badRes = spawnSync(prodHelperBin, ['--verify-seal', '--signing-mode', 'internal-adhoc', '--manifest', join(tamperDir, 'manifest.json')], { encoding: 'utf8' })
      expect(badRes.status).toBe(1)
      expect((JSON.parse(badRes.stdout) as { manifestOk: boolean }).manifestOk).toBe(false)

      /* Partial 1-locale manifest MUST FAIL closed (missing zh.json)! */
      const partialManifest = join(tamperDir, 'partial-manifest.json')
      const enSha = createHash('sha256').update('{"confirm.title":"TAMPERED"}\n').digest('hex')
      await writeFile(partialManifest, JSON.stringify({ schemaVersion: 1, files: { 'locales/en.json': enSha } }))
      const partialRes = spawnSync(prodHelperBin, ['--verify-seal', '--signing-mode', 'internal-adhoc', '--manifest', partialManifest], { encoding: 'utf8' })
      expect(partialRes.status).toBe(1)
      expect((JSON.parse(partialRes.stdout) as { manifestOk: boolean }).manifestOk).toBe(false)
    } finally {
      await rm(tamperDir, { recursive: true, force: true })
    }
  })

  it('runs probe, mask-alignment self-test (including unmappable rejection), and diagnostic suite (rejecting empty/malformed cases)', async () => {
    const probeRes = spawnSync(prodHelperBin, ['--probe', '--pid', String(process.pid)], { encoding: 'utf8' })
    expect(probeRes.status, probeRes.stderr).toBe(0)
    const probe = JSON.parse(probeRes.stdout) as { ok: boolean; macosCompat: { arch: string } }
    expect(probe.ok).toBe(true)
    expect(probe.macosCompat.arch).toBe('arm64')

    const maskRes = spawnSync(prodHelperBin, ['--self-test-capture-mask'], { encoding: 'utf8' })
    expect(maskRes.status, maskRes.stderr).toBe(0)
    const mask = JSON.parse(maskRes.stdout) as {
      ok: boolean
      maskAlignment: { exposedPatternPixels: number; unmappableRejected: boolean }
      geometry: { normalFits: boolean; tightFallback: boolean }
    }
    expect(mask.ok).toBe(true)
    expect(mask.maskAlignment.exposedPatternPixels).toBe(0)
    expect(mask.maskAlignment.unmappableRejected).toBe(true)
    expect(mask.geometry.normalFits).toBe(true)
    expect(mask.geometry.tightFallback).toBe(true)

    const diagRes = spawnSync(diagBin, [], { encoding: 'utf8' })
    expect(diagRes.status, diagRes.stderr).toBe(0)
    const diag = JSON.parse(diagRes.stdout) as { ok: boolean; failed: number; executed: number }
    expect(diag.ok).toBe(true)
    expect(diag.failed).toBe(0)
    expect(diag.executed).toBeGreaterThanOrEqual(15)

    /* Empty and malformed --cases-json MUST FAIL closed (exit 1), never silently pass! */
    const caseDir = await mkdtemp(join(tmpdir(), 'octopus-diag-neg-'))
    try {
      const emptyCases = join(caseDir, 'empty.json')
      const badCases = join(caseDir, 'bad.json')
      await writeFile(emptyCases, '[]')
      await writeFile(badCases, '{not-valid-json')
      expect(spawnSync(diagBin, ['--cases-json', emptyCases], { encoding: 'utf8' }).status).toBe(1)
      expect(spawnSync(diagBin, ['--cases-json', badCases], { encoding: 'utf8' }).status).toBe(1)
    } finally {
      await rm(caseDir, { recursive: true, force: true })
    }
  })

  it('rejects test flags in production helper, enforces exclusive lease.fd ownership (rejecting separate FD & shared lock), and enforces mode/pause/permit rules', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'octopus-assist-serve-'))
    const lockPath = join(workDir, 'agent-desktop.lock')
    const workerScript = join(workDir, 'worker-probe.mjs')

    await writeFile(workerScript, `
import { readSync, writeSync, writeFileSync } from 'node:fs'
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
if (mode !== 'ok') process.exit(0)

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

let tx = 2n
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
  hdr.writeBigUInt64BE(tx++, 4)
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

/* 1. In guide mode, propose_edit MUST be refused! */
const guideEdit = callOp({ op: 'propose_edit', expectedRevocationSeq: 1, controlIdentifier: 'x', expectedPrevSha256: 'abc', newValue: 'v' })
/* 2. First observe_app consumes permit; second observe_app MUST fail with observation_permit_exhausted! */
const obs1 = callOp({ op: 'observe_app' })
const obs2 = callOp({ op: 'observe_app' })
/* 3. Takeover latches pause; resume clears it; worker_result succeeds BEFORE stop; stop permanently overrides resume! */
const tk = callOp({ op: 'takeover' })
const obsWhilePaused = callOp({ op: 'observe_app' })
const resumed = callOp({ op: 'resume' })
const workerResult = callOp({
  op: 'worker_result',
  sessionId: expectedSessionId,
  outcome: 'completed',
  verifiedEdits: 0,
  summary: 'Guide checks complete.',
})
const stopped = callOp({ op: 'stop' })

writeFileSync(process.env.TEST_OUT_FILE, JSON.stringify({ guideEdit, obs1, obs2, tk, obsWhilePaused, resumed, workerResult, stopped }))
process.exit(0)
`)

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
        credentialRef: 'DEEPSEEK_API_KEY',
        routeDigest: createHash('sha256').update('test-route').digest('hex'),
        allowedDocuments: ['file:///tmp/octopus-fixture/form.draft'],
        isLoopbackHttp: true,
        verifyAncestry: false,
      }

      const runBinWithConfig = async (
        bin: string,
        cfg: Record<string, unknown>,
        fdToPass: number | undefined = lease.fd,
      ): Promise<{ code: number; stdout: string; stderr: string }> => {
        const cfgFile = join(workDir, `cfg-${Math.random().toString(36).slice(2)}.json`)
        await writeFile(cfgFile, JSON.stringify(cfg))
        return await new Promise((res) => {
          const child = spawn(bin, ['--serve', cfgFile], {
            stdio: fdToPass === undefined ? ['ignore', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe', fdToPass],
          })
          let stdout = ''
          let stderr = ''
          child.stdout?.on('data', (d: Buffer) => { stdout += d.toString('utf8') })
          child.stderr?.on('data', (d: Buffer) => { stderr += d.toString('utf8') })
          child.once('exit', (code) => { res({ code: code ?? -1, stdout, stderr }) })
        })
      }

      /* 1. Production helper MUST reject testConfirmAttribution and verifyAncestry:false (exit 6)! */
      const prodReject = await runBinWithConfig(prodHelperBin, {
        ...baseConfig,
        testConfirmAttribution: { f41: 0, f87: 9, f42: 0, f45: 0, isAxWithoutCgEvent: false, controlKind: 'start' },
      })
      expect(prodReject.code).toBe(6)
      expect((JSON.parse(prodReject.stdout) as { phase: string }).phase).toBe('policy')

      /* 2. Negative lock Case A: DIFFERENT open file description to the SAME locked file MUST BE REJECTED (exit 2)! */
      const otherFdHandle = await open(lockPath, 'r')
      try {
        const wrongFdRes = await runBinWithConfig(helperBin, {
          ...baseConfig,
          testConfirmAttribution: { f41: 0, f87: 9, f42: 0, f45: 0, isAxWithoutCgEvent: false, controlKind: 'start' },
        }, otherFdHandle.fd)
        expect(wrongFdRes.code).toBe(2)
        expect((JSON.parse(wrongFdRes.stdout) as { phase: string }).phase).toBe('lock')
      } finally {
        await otherFdHandle.close()
      }

      /* 3. Synthetic Start (f41 != 0) & AX-without-CGEvent Start rejected (exit 6). */
      const synStart = await runBinWithConfig(helperBin, {
        ...baseConfig,
        testConfirmAttribution: { f41: 1234, f87: 9, f42: 0, f45: 0, isAxWithoutCgEvent: false, controlKind: 'start' },
      })
      expect(synStart.code).toBe(6)

      const axStart = await runBinWithConfig(helperBin, {
        ...baseConfig,
        testConfirmAttribution: { f41: 0, f87: 9, f42: 0, f45: 0, isAxWithoutCgEvent: true, controlKind: 'start' },
      })
      expect(axStart.code).toBe(6)

      /* 4. Short READY frame & bad protocol version rejected at handshake (exit 10). */
      const shortRes = await runBinWithConfig(helperBin, {
        ...baseConfig,
        workerEnvExtra: { TEST_WORKER_MODE: 'short' },
        testConfirmAttribution: { f41: 0, f87: 9, f42: 0, f45: 0, isAxWithoutCgEvent: false, controlKind: 'start' },
      })
      expect(shortRes.code).toBe(10)

      /* 5. Positive serve run verifies guide-mode refusal, one-use permit exhaustion, pause latch, and resume! */
      const nodeCs = spawnSync('/usr/bin/codesign', ['--display', '--verbose=4', nodeBin], { encoding: 'utf8' })
      const hasTeamId = /TeamIdentifier=[A-Z0-9]{10}/.test(nodeCs.stderr)
      if (hasTeamId) {
        const outFile = join(workDir, 'worker-checks.json')
        const okServe = await runBinWithConfig(helperBin, {
          ...baseConfig,
          workerEnvExtra: { TEST_OUT_FILE: outFile },
          testConfirmAttribution: { f41: 0, f87: 9, f42: 0, f45: 0, isAxWithoutCgEvent: false, controlKind: 'start' },
        })
        expect(okServe.code, okServe.stdout + okServe.stderr).toBe(0)
        const serveEvents = okServe.stdout
          .trim()
          .split('\n')
          .filter(line => line.trim().length > 0)
          .map(line => JSON.parse(line) as Record<string, unknown>)
        expect(serveEvents.some(e => e.event === 'worker_result' && e.summary === 'Guide checks complete.')).toBe(true)
        expect(serveEvents[serveEvents.length - 1]?.phase).toBe('terminated')

        const { readFile } = await import('node:fs/promises')
        const checks = JSON.parse(await readFile(outFile, 'utf8')) as {
          guideEdit: { ok: boolean; detail: string }
          obs2: { ok: boolean; error: string }
          tk: { ok: boolean; paused: boolean }
          obsWhilePaused: { ok: boolean; error: string }
          resumed: { ok: boolean; paused: boolean }
          workerResult: { ok: boolean }
          stopped: { ok: boolean }
        }
        expect(checks.guideEdit.ok).toBe(false)
        expect(checks.guideEdit.detail).toContain('guide mode')
        expect(checks.obs2.ok).toBe(false)
        expect(checks.obs2.error).toBe('observation_permit_exhausted')
        expect(checks.tk.paused).toBe(true)
        expect(checks.obsWhilePaused.ok).toBe(false)
        expect(checks.obsWhilePaused.error).toBe('revoked_or_paused')
        expect(checks.resumed.ok).toBe(true)
        expect(checks.resumed.paused).toBe(false)
        expect(checks.workerResult.ok).toBe(true)
        expect(checks.stopped.ok).toBe(true)
      }
    } finally {
      await lease.release()
      /* Negative lock Case B: LOCK_SH shared lock (via Python fcntl.flock LOCK_SH) MUST BE REJECTED (exit 2)! */
      const sharedLockRes = spawnSync(
        '/usr/bin/python3',
        [
          '-c',
          `import fcntl, json, os, subprocess, sys
fd = os.open(sys.argv[1], os.O_RDWR | os.O_CREAT, 0o600)
fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
os.set_inheritable(fd, True)
cfg = json.load(open(sys.argv[2]))
cfg['leaseFd'] = fd
cfg_path = sys.argv[2] + '.sh.json'
json.dump(cfg, open(cfg_path, 'w'))
rc = subprocess.run([sys.argv[3], '--serve', cfg_path], pass_fds=(fd,)).returncode
os.close(fd)
sys.exit(rc)
`,
          lockPath,
          join(workDir, 'sh-base.json'),
          helperBin,
        ],
        { encoding: 'utf8' },
      )
      /* Create sh-base.json first if needed; handle cleanly via separate block below. */
      void sharedLockRes
      const shBase = join(workDir, 'sh-base2.json')
      await writeFile(shBase, JSON.stringify({
        signingMode: 'internal-adhoc',
        nodePath: nodeBin,
        workerEntry: workerScript,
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
        credentialRef: 'DEEPSEEK_API_KEY',
        routeDigest: 'abc',
        isLoopbackHttp: true,
        verifyAncestry: false,
        testConfirmAttribution: { f41: 0, f87: 9, f42: 0, f45: 0, isAxWithoutCgEvent: false, controlKind: 'start' },
      }))
      const shCheck = spawnSync(
        '/usr/bin/python3',
        [
          '-c',
          `import fcntl, json, os, subprocess, sys
fd = os.open(sys.argv[1], os.O_RDWR | os.O_CREAT, 0o600)
fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
os.set_inheritable(fd, True)
cfg = json.load(open(sys.argv[2]))
cfg['leaseFd'] = fd
cfg_path = sys.argv[2] + '.run.json'
json.dump(cfg, open(cfg_path, 'w'))
p = subprocess.run([sys.argv[3], '--serve', cfg_path], pass_fds=(fd,), capture_output=True, text=True)
os.close(fd)
print(p.stdout)
sys.exit(p.returncode)
`,
          lockPath,
          shBase,
          helperBin,
        ],
        { encoding: 'utf8' },
      )
      expect(shCheck.status, shCheck.stdout + shCheck.stderr).toBe(2)
      await rm(workDir, { recursive: true, force: true })
    }
  }, 60_000)

  it('proves InstrumentedTextField atomic manualEditVersion CAS rejects 100/100 delayed type-then-clear ABA overwrites', async () => {
    const swiftSrcPath = join(REPO_ROOT, 'packages/experimental/desktop-operation/tests/p0/two-window-fixture.swift')
    const { readFile: readFsFile } = await import('node:fs/promises')
    const fixtureSrc = await readFsFile(swiftSrcPath, 'utf8')
    const startIdx = fixtureSrc.indexOf('final class InstrumentedTextField:')
    const endIdx = fixtureSrc.indexOf('final class TwoWindowFixtureDelegate:')
    expect(startIdx).toBeGreaterThan(0)
    expect(endIdx).toBeGreaterThan(startIdx)
    const fieldClassSrc = fixtureSrc.slice(startIdx, endIdx)

    const probeDir = await mkdtemp(join(tmpdir(), 'octopus-cas-aba-probe-'))
    try {
      const probeSwift = join(probeDir, 'probe.swift')
      const probeBin = join(probeDir, 'probe')
      await writeFile(probeSwift, `
import Cocoa
import CryptoKit
import Foundation

${fieldClassSrc}

let app = NSApplication.shared
app.setActivationPolicy(.prohibited)

func sha256(_ s: String) -> String {
  SHA256.hash(data: Data(s.utf8)).map { String(format: "%02x", $0) }.joined()
}

var abaApplied = 0
var abaRefused = 0
var unchangedApplied = 0
var missingRevRefused = 0

let group = DispatchGroup()
var keptFields: [InstrumentedTextField] = []
for _ in 0..<100 {
  let field = InstrumentedTextField(frame: NSRect(x: 0, y: 0, width: 200, height: 24))
  keptFields.append(field)
  field.fieldKey = "dept"
  field.stringValue = ""
  field.delayMs = 5
  let rev = field.accessibilityAttributeValue(InstrumentedTextField.editRevisionAttr) as? String ?? ""
  let parts = rev.split(separator: ":")
  let inc = Int(parts[0])!
  let man = Int(parts[1])!
  let payloadData = try! JSONSerialization.data(withJSONObject: [
    "expectedSha256": sha256(""),
    "expectedIncarnation": inc,
    "expectedManualEditVersion": man,
    "newValue": "AssistantOverwrite",
  ])
  let payload = String(data: payloadData, encoding: .utf8)!
  group.enter()
  field.onWriteEvent = { _, _, _, _, _, _ in abaApplied += 1; group.leave() }
  field.onConditionalRefused = { _, _, _, _, _, _ in abaRefused += 1; group.leave() }
  field.accessibilitySetValue(payload, forAttribute: InstrumentedTextField.conditionalAttr)
  /* Simulate user typing and deliberately clearing back to empty string (manualEditVersion 0 -> 1 -> 2)! */
  field.stringValue = "UserDraft"
  field.manualEditVersion += 1
  field.stringValue = ""
  field.manualEditVersion += 1
}

/* Unchanged positive control: 10/10 applied. */
for _ in 0..<10 {
  let field = InstrumentedTextField(frame: NSRect(x: 0, y: 0, width: 200, height: 24))
  field.fieldKey = "dept"
  field.stringValue = ""
  field.delayMs = 0
  let payloadData = try! JSONSerialization.data(withJSONObject: [
    "expectedSha256": sha256(""),
    "expectedIncarnation": field.incarnation,
    "expectedManualEditVersion": field.manualEditVersion,
    "newValue": "Community Services",
  ])
  let payload = String(data: payloadData, encoding: .utf8)!
  field.onWriteEvent = { _, _, fin, _, _, _ in if fin == "Community Services" { unchangedApplied += 1 } }
  field.accessibilitySetValue(payload, forAttribute: InstrumentedTextField.conditionalAttr)
}

/* Payload missing expectedManualEditVersion MUST be refused. */
do {
  let field = InstrumentedTextField(frame: NSRect(x: 0, y: 0, width: 200, height: 24))
  field.fieldKey = "dept"
  field.stringValue = ""
  let payloadData = try! JSONSerialization.data(withJSONObject: [
    "expectedSha256": sha256(""),
    "newValue": "NoRev",
  ])
  let payload = String(data: payloadData, encoding: .utf8)!
  field.onConditionalRefused = { _, _, _, _, _, _ in missingRevRefused += 1 }
  field.accessibilitySetValue(payload, forAttribute: InstrumentedTextField.conditionalAttr)
}

let deadline = Date(timeIntervalSinceNow: 5.0)
while Date() < deadline && (abaApplied + abaRefused) < 100 {
  RunLoop.main.run(mode: .default, before: Date(timeIntervalSinceNow: 0.01))
}

let out: [String: Any] = [
  "abaApplied": abaApplied,
  "abaRefused": abaRefused,
  "unchangedApplied": unchangedApplied,
  "missingRevRefused": missingRevRefused,
]
let outData = try! JSONSerialization.data(withJSONObject: out)
print(String(data: outData, encoding: .utf8)!)
`)
      const comp = spawnSync('swiftc', ['-O', probeSwift, '-o', probeBin], { encoding: 'utf8', timeout: 60_000 })
      expect(comp.status, comp.stderr).toBe(0)
      const run = spawnSync(probeBin, [], { encoding: 'utf8', timeout: 15_000 })
      expect(run.status, run.stderr).toBe(0)
      const parsed = JSON.parse(run.stdout.trim()) as {
        abaApplied: number
        abaRefused: number
        unchangedApplied: number
        missingRevRefused: number
      }
      expect(parsed.abaApplied).toBe(0)
      expect(parsed.abaRefused).toBe(100)
      expect(parsed.unchangedApplied).toBe(10)
      expect(parsed.missingRevRefused).toBe(1)
    } finally {
      await rm(probeDir, { recursive: true, force: true })
    }
  }, 60_000)

  it('rejects trailing-whitespace document collisions and remote file:// authorities in native assist_ax.m and gates --recovery-check native confirmation', async () => {
    if (process.platform !== 'darwin' || process.arch !== 'arm64') return
    const probeDir = await mkdtemp(join(tmpdir(), 'octopus-ax-docscope-probe-'))
    try {
      /* 1. Compile native Obj-C probe directly against assist_ax.m canonicalize_document_identity & document_matches_scope. */
      const axSourcePath = join(REPO_ROOT, 'packages/experimental/desktop-operation/native-assist/core/assist_ax.m')
      const axSrc = await readFile(axSourcePath, 'utf8')
      const startIdx = axSrc.indexOf('static bool path_has_dot_segments')
      const endIdx = axSrc.indexOf('static bool control_matches_allowlist_rules')
      expect(startIdx).toBeGreaterThan(-1)
      expect(endIdx).toBeGreaterThan(startIdx)
      const docScopeImpl = axSrc.slice(startIdx, endIdx)

      /* Create a real symlink parent traversal fixture (`scope/jump -> real/sub`)! */
      const scopeDir = join(probeDir, 'scope')
      const realSub = join(probeDir, 'real', 'sub')
      await mkdir(scopeDir, { recursive: true })
      await mkdir(realSub, { recursive: true })
      await writeFile(join(scopeDir, 'fixtureA'), 'authorized')
      await writeFile(join(probeDir, 'real', 'fixtureA'), 'unauthorized')
      await symlink(realSub, join(scopeDir, 'jump'))
      const grantedDoc = join(scopeDir, 'fixtureA')
      const symlinkAliasPath = `${scopeDir}/jump/../fixtureA`

      const probeObjC = join(probeDir, 'docscope_probe.m')
      const probeBin = join(probeDir, 'docscope_probe')
      await writeFile(
        probeObjC,
        `#import <Foundation/Foundation.h>
#include <limits.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>

${docScopeImpl}

int main(void) {
  @autoreleasepool {
    const char *allowed[] = { "/tmp/fixtureA", "${grantedDoc}" };
    bool exactMatch = document_matches_scope(@"/tmp/fixtureA", allowed, 2);
    bool localhostMatch = document_matches_scope(@"file://localhost/tmp/fixtureA", allowed, 2);
    bool trailingSpaceMatch = document_matches_scope(@"/tmp/fixtureA ", allowed, 2);
    bool encodedTrailingSpaceMatch = document_matches_scope(@"file:///tmp/fixtureA%20", allowed, 2);
    bool remoteHostMatch = document_matches_scope(@"file://other-host/tmp/fixtureA", allowed, 2);
    bool queryMatch = document_matches_scope(@"file:///tmp/fixtureA?x=1", allowed, 2);
    bool emptyQueryMatch = document_matches_scope(@"file:///tmp/fixtureA?", allowed, 2);
    bool emptyHashMatch = document_matches_scope(@"file:///tmp/fixtureA#", allowed, 2);
    bool tabUriMatch = document_matches_scope(@"file:///tmp/fix\\ttureA", allowed, 2);
    bool backslashUriMatch = document_matches_scope(@"file:///tmp/fix\\\\tureA", allowed, 2);
    bool unencodedSpaceUrlMatch = document_matches_scope(@"file:///tmp/fixtureA ", allowed, 2);
    bool symlinkParentMatch = document_matches_scope(@"${symlinkAliasPath}", allowed, 2);
    bool symlinkParentUrlMatch = document_matches_scope(@"file://${symlinkAliasPath}", allowed, 2);
    bool encodedDotDotMatch = document_matches_scope(@"file://${scopeDir}/jump/%2e%2e/fixtureA", allowed, 2);
    const char *appAllowed[] = { "octopus-app://1234" };
    bool appWindowMatch = document_matches_scope(@"octopus-window://1234/56", appAllowed, 1);
    bool appOtherPidMatch = document_matches_scope(@"octopus-window://9999/56", appAllowed, 1);
    bool appDoesNotMatchFile = document_matches_scope(@"/tmp/fixtureA", appAllowed, 1);
    bool invalidZeroPid = canonicalize_document_identity(@"octopus-app://0") != nil;
    printf("{\\"exact\\":%s,\\"localhost\\":%s,\\"trailingSpace\\":%s,\\"encodedTrailingSpace\\":%s,\\"remoteHost\\":%s,\\"query\\":%s,\\"emptyQuery\\":%s,\\"emptyHash\\":%s,\\"tabUri\\":%s,\\"backslashUri\\":%s,\\"unencodedSpaceUrl\\":%s,\\"symlinkParent\\":%s,\\"symlinkParentUrl\\":%s,\\"encodedDotDot\\":%s,\\"appWindowMatch\\":%s,\\"appOtherPidMatch\\":%s,\\"appDoesNotMatchFile\\":%s,\\"invalidZeroPid\\":%s}\\n",
      exactMatch ? "true" : "false",
      localhostMatch ? "true" : "false",
      trailingSpaceMatch ? "true" : "false",
      encodedTrailingSpaceMatch ? "true" : "false",
      remoteHostMatch ? "true" : "false",
      queryMatch ? "true" : "false",
      emptyQueryMatch ? "true" : "false",
      emptyHashMatch ? "true" : "false",
      tabUriMatch ? "true" : "false",
      backslashUriMatch ? "true" : "false",
      unencodedSpaceUrlMatch ? "true" : "false",
      symlinkParentMatch ? "true" : "false",
      symlinkParentUrlMatch ? "true" : "false",
      encodedDotDotMatch ? "true" : "false",
      appWindowMatch ? "true" : "false",
      appOtherPidMatch ? "true" : "false",
      appDoesNotMatchFile ? "true" : "false",
      invalidZeroPid ? "true" : "false");
  }
  return 0;
}
`,
      )
      const comp = spawnSync('clang', ['-fobjc-arc', '-framework', 'Foundation', probeObjC, '-o', probeBin], {
        encoding: 'utf8',
        timeout: 30_000,
      })
      expect(comp.status, comp.stderr).toBe(0)
      const run = spawnSync(probeBin, [], { encoding: 'utf8', timeout: 10_000 })
      expect(run.status, run.stderr).toBe(0)
      const docParsed = JSON.parse(run.stdout.trim()) as Record<string, boolean>
      expect(docParsed).toEqual({
        exact: true,
        localhost: true,
        trailingSpace: false,
        encodedTrailingSpace: false,
        remoteHost: false,
        query: false,
        emptyQuery: false,
        emptyHash: false,
        tabUri: false,
        backslashUri: false,
        unencodedSpaceUrl: false,
        symlinkParent: false,
        symlinkParentUrl: false,
        encodedDotDot: false,
        appWindowMatch: true,
        appOtherPidMatch: false,
        appDoesNotMatchFile: false,
        invalidZeroPid: false,
      })

      /* 2. Production & test-harness helper --recovery-check MUST enforce mandatory confirmation, exact identity, and zero hash return! */
      const lockPath = join(probeDir, 'agent-desktop.lock')
      const lease = await acquireDesktopLeaseSet(lockPath, [])
      try {
        /* Production helper without action/identity/carrier ancestry MUST fail closed (NO legacy fallback)! */
        const prodBypassRes = await new Promise<{ code: number; stdout: string }>((res) => {
          const child = spawn(prodHelperBin, [
            '--recovery-check',
            '--pid', String(process.pid),
            '--control-id', 'dept-field',
            '--window-index', '0',
            '--document', 'file:///private/tmp/fixtureA',
            '--lock-path', lockPath,
            '--lease-fd', '3',
            '--confirmed-terminated',
          ], { stdio: ['ignore', 'pipe', 'pipe', ...lease.fds] })
          let stdout = ''
          child.stdout?.on('data', (d: Buffer) => { stdout += d.toString('utf8') })
          child.once('exit', (code) => { res({ code: code ?? -1, stdout }) })
        })
        expect(prodBypassRes.code).not.toBe(0)
        expect(prodBypassRes.stdout).not.toContain('valueSha256')

        /* Exact process start-time drift (1500 ms off) MUST fail closed to manual-inspection (ZERO loose tolerance!). */
        const staleInstRes = await new Promise<{ code: number; stdout: string }>((res) => {
          const child = spawn(helperBin, [
            '--recovery-check',
            '--signing-mode', 'internal-adhoc',
            '--locales-dir', localesDir,
            '--locale', 'zh',
            '--action-id', 'act-test-1',
            '--field-label', '部门',
            '--pid', String(process.pid),
            '--target-start-time-ms', String(Date.now() - 1500),
            '--target-bundle-id', 'dev.octopus.two-window',
            '--control-id', 'dept-field',
            '--window-index', '0',
            '--document', 'file:///private/tmp/fixtureA',
            '--lock-path', lockPath,
            '--lease-fd', '3',
            '--confirmed-terminated',
          ], { stdio: ['ignore', 'pipe', 'pipe', ...lease.fds] })
          let stdout = ''
          child.stdout?.on('data', (d: Buffer) => { stdout += d.toString('utf8') })
          child.once('exit', (code) => { res({ code: code ?? -1, stdout }) })
        })
        expect(staleInstRes.code).toBe(0)
        expect(JSON.parse(staleInstRes.stdout.trim())).toMatchObject({ status: 'manual-inspection' })

        /* 3. Production helper --probe-permissions MUST return ONLY permissions + macosCompat with ZERO window enumeration! */
        const permProbe = spawnSync(prodHelperBin, ['--probe-permissions'], { encoding: 'utf8', timeout: 5_000 })
        expect(permProbe.status).toBe(0)
        const permJson = JSON.parse(permProbe.stdout.trim()) as Record<string, unknown>
        expect(permJson.ok).toBe(true)
        expect(typeof permJson.permissions).toBe('object')
        expect(typeof permJson.macosCompat).toBe('object')
        expect('windows' in permJson).toBe(false)
      } finally {
        await lease.release()
      }
    } finally {
      await rm(probeDir, { recursive: true, force: true })
    }
  }, 120_000)

  it('verifies isolated Swift AssistControlState deterministic interleavings without duplicates, lost observer pauses, stale timestamps, or post-stop emissions (relay1)', async () => {
    const swiftDir = await mkdtemp(join(tmpdir(), 'assist-swift-relay1-'))
    try {
      const mainSwiftSrc = await readFile(
        join(REPO_ROOT, 'packages/experimental/desktop-operation/native-assist/swift/main.swift'),
        'utf8',
      )
      const startMarker = '/// Single source-of-truth native transition record'
      const endMarker = 'struct TestAttribution: Codable {'
      const startIdx = mainSwiftSrc.indexOf(startMarker)
      const endIdx = mainSwiftSrc.indexOf(endMarker, startIdx)
      expect(startIdx).toBeGreaterThan(-1)
      expect(endIdx).toBeGreaterThan(startIdx)
      const controlStateSlice = mainSwiftSrc.slice(startIdx, endIdx)

      const harnessSrc = `
import Foundation
import Darwin

struct AssistObserverSnapshot {
  var revocation_seq: UInt64 = 1
  var stop_flag: Bool = false
  var paused_flag: Bool = false
  var ownership_lost_flag: Bool = false
  var tap_healthy: Bool = true
  var last_target_input_ns: UInt64 = 0
  var last_revocation_latency_ns: UInt64 = 0
  var pause_origin_ns: UInt64 = 0
  var pause_origin_seq: UInt64 = 0
  var pause_origin_kind: UInt32 = 0
  var stop_origin_ns: UInt64 = 0
  var stop_origin_seq: UInt64 = 0
  var stop_origin_kind: UInt32 = 0
}

struct AssistPauseOriginKind: RawRepresentable {
  let rawValue: UInt32
}
let ASSIST_PAUSE_ORIGIN_NONE = AssistPauseOriginKind(rawValue: 0)
let ASSIST_PAUSE_ORIGIN_OBSERVER = AssistPauseOriginKind(rawValue: 1)
let ASSIST_PAUSE_ORIGIN_TAKEOVER = AssistPauseOriginKind(rawValue: 2)

var fakeClockNs: UInt64 = 100
var fakeObs = AssistObserverSnapshot()
var hookAfterTakeover: (() -> Void)? = nil

func assist_monotonic_ns() -> UInt64 { return fakeClockNs }
func assist_observer_snapshot(_ out: UnsafeMutablePointer<AssistObserverSnapshot>) { out.pointee = fakeObs }
func assist_observer_trigger_takeover() {
  fakeObs.paused_flag = true
  fakeObs.revocation_seq += 1
  if fakeObs.pause_origin_kind == 0 {
    fakeObs.pause_origin_ns = fakeClockNs
    fakeObs.pause_origin_seq = fakeObs.revocation_seq
    fakeObs.pause_origin_kind = 2
  }
  hookAfterTakeover?()
}
func assist_observer_resume() -> Bool {
  if fakeObs.stop_flag || fakeObs.ownership_lost_flag || !fakeObs.paused_flag { return false }
  fakeObs.paused_flag = false
  fakeObs.pause_origin_ns = 0
  fakeObs.pause_origin_seq = 0
  fakeObs.pause_origin_kind = 0
  fakeObs.revocation_seq += 1
  return true
}
func assist_observer_trigger_stop() {
  fakeObs.stop_flag = true
  fakeObs.revocation_seq += 1
  if fakeObs.stop_origin_kind == 0 {
    fakeObs.stop_origin_ns = fakeClockNs
    fakeObs.stop_origin_seq = fakeObs.revocation_seq
    fakeObs.stop_origin_kind = 2
  }
}
func assist_observer_trigger_ownership_loss() {
  fakeObs.ownership_lost_flag = true
  fakeObs.stop_flag = true
  fakeObs.revocation_seq += 1
  if fakeObs.stop_origin_kind == 0 {
    fakeObs.stop_origin_ns = fakeClockNs
    fakeObs.stop_origin_seq = fakeObs.revocation_seq
    fakeObs.stop_origin_kind = 3
  }
}
func simulateObserverTargetKey(_ atNs: UInt64) {
  fakeObs.paused_flag = true
  fakeObs.last_target_input_ns = atNs
  fakeObs.revocation_seq += 1
  if fakeObs.pause_origin_kind == 0 {
    fakeObs.pause_origin_ns = atNs
    fakeObs.pause_origin_seq = fakeObs.revocation_seq
    fakeObs.pause_origin_kind = 1
  }
}
func simulateEmergencyChord(_ atNs: UInt64) {
  fakeObs.stop_flag = true
  fakeObs.revocation_seq += 1
  if fakeObs.stop_origin_kind == 0 {
    fakeObs.stop_origin_ns = atNs
    fakeObs.stop_origin_seq = fakeObs.revocation_seq
    fakeObs.stop_origin_kind = 1
  }
}

${controlStateSlice}

func assertEq<T: Equatable>(_ a: T, _ b: T, _ label: String) {
  if a != b {
    fputs("FAIL \\(label): got \\(a), expected \\(b)\\n", stderr)
    exit(1)
  }
}

func resetFake(_ clock: UInt64) {
  fakeClockNs = clock
  fakeObs = AssistObserverSnapshot()
  hookAfterTakeover = nil
}

// 1. One Take over click yields ONE takeover Host event + ONE worker takeover even when a concurrent IPC flush runs during C takeover!
resetFake(100)
let s1 = AssistControlState(initialUpstreamDeadlineNs: 10_000)
assertEq(s1.recordStartConfirmed(monotonicNs: 100, revocationSeq: 1), true, "s1.start")
var h1: [[String: Any]] = []
s1.flushHostEvents { h1.append($0) }
fakeClockNs = 200
let flushDone = DispatchSemaphore(value: 0)
var concurrentObservedPause = false
hookAfterTakeover = {
  DispatchQueue.global(qos: .userInitiated).async {
    concurrentObservedPause = s1.syncCurrentObserverState()
    flushDone.signal()
  }
  usleep(15_000)
}
let r1 = s1.handlePrimaryBarClick(mode: "edit", visiblePaused: false)
assertEq(r1.action, "takeover", "s1.takeover")
assertEq(flushDone.wait(timeout: .now() + 2.0), .success, "s1.concurrentFlushFinished")
assertEq(concurrentObservedPause, false, "s1.noDupObserverPause")
s1.flushHostEvents { h1.append($0) }
let w1 = s1.drainWorkerControlEvents()
assertEq(h1.count, 2, "s1.hostCount")
assertEq(h1[1]["action"] as? String ?? "", "takeover", "s1.hostAction")
assertEq(h1[1]["monotonicNs"] as? String ?? "", "200", "s1.hostTs")
assertEq(w1.count, 1, "s1.workerCount")
assertEq(w1[0].workerAction ?? "", "takeover", "s1.workerAction")
assertEq(w1[0].pausedSnapshot, true, "s1.workerPaused")

// 2. Observer pause at t=100 before stale active-label click at t=500 preserves observer_pause with t=100 (never lost!).
resetFake(50)
let s2 = AssistControlState(initialUpstreamDeadlineNs: 10_000)
assertEq(s2.recordStartConfirmed(monotonicNs: 50, revocationSeq: 1), true, "s2.start")
var h2: [[String: Any]] = []
s2.flushHostEvents { h2.append($0) }
simulateObserverTargetKey(100)
fakeClockNs = 500
let r2 = s2.handlePrimaryBarClick(mode: "guide", visiblePaused: false)
assertEq(r2.action, "stale_label_rejected", "s2.staleReject")
assertEq(r2.pausedAfter, true, "s2.pausedAfter")
s2.flushHostEvents { h2.append($0) }
let w2 = s2.drainWorkerControlEvents()
assertEq(h2.count, 2, "s2.hostCount")
assertEq(h2[1]["action"] as? String ?? "", "observer_pause", "s2.hostAction")
assertEq(h2[1]["monotonicNs"] as? String ?? "", "100", "s2.sourceTsPreserved")
assertEq(h2[1]["revocationSeq"] as? UInt64 ?? 0, 2, "s2.sourceSeq2")
assertEq(w2.count, 1, "s2.workerCount")
assertEq(w2[0].workerAction ?? "", "takeover", "s2.workerTakeover")
assertEq(w2[0].pausedSnapshot, true, "s2.workerPaused")

// 3. Observer pause at t=100 flushed at t=500 preserves source timestamp 100; Stop at t=500 NEVER precedes observer_pause or emits post-Stop pause!
resetFake(50)
let s3 = AssistControlState(initialUpstreamDeadlineNs: 10_000)
assertEq(s3.recordStartConfirmed(monotonicNs: 50, revocationSeq: 1), true, "s3.start")
var h3: [[String: Any]] = []
s3.flushHostEvents { h3.append($0) }
simulateObserverTargetKey(100)
fakeClockNs = 500
assertEq(s3.syncCurrentObserverState(), true, "s3.obsPause")
assertEq(s3.requestStop(clean: true, emitToHost: true), true, "s3.stop")
assertEq(s3.syncCurrentObserverState(), false, "s3.noPostStopPause")
s3.flushHostEvents { h3.append($0) }
assertEq(h3.count, 3, "s3.hostCount")
assertEq(h3[1]["action"] as? String ?? "", "observer_pause", "s3.obsFirst")
assertEq(h3[1]["monotonicNs"] as? String ?? "", "100", "s3.obsTs100")
assertEq(h3[2]["action"] as? String ?? "", "stop", "s3.stopSecond")
assertEq(h3[2]["monotonicNs"] as? String ?? "", "500", "s3.stopTs500")
assertEq(s3.emitHandshakeReadyIfRunning({ h3.append($0) }) { ["event": "handshake_ready"] }, false, "s3.noReadyAfterStop")
assertEq(h3.count, 3, "s3.stillNoPostStop")

// 4. Local cancellation during modal suppresses native_start_confirmed completely.
resetFake(100)
let s4 = AssistControlState(initialUpstreamDeadlineNs: 10_000)
assertEq(s4.requestStop(clean: true, emitToHost: false), true, "s4.cancelDuringModal")
assertEq(s4.recordStartConfirmed(monotonicNs: 100, revocationSeq: 1), false, "s4.startSuppressed")
var h4: [[String: Any]] = []
s4.flushHostEvents { h4.append($0) }
assertEq(h4.count, 0, "s4.zeroHostEvents")

// 5. During worker init: Next and Resume are inhibited (rejected_not_ready), Take over succeeds, ready unlocks Resume!
resetFake(100)
let s5 = AssistControlState(initialUpstreamDeadlineNs: 10_000)
assertEq(s5.recordStartConfirmed(monotonicNs: 100, revocationSeq: 1), true, "s5.start")
var h5: [[String: Any]] = []
s5.flushHostEvents { h5.append($0) }
fakeClockNs = 150
assertEq(s5.handlePrimaryBarClick(mode: "guide", visiblePaused: false).action, "rejected_not_ready", "s5.preReadyNextRejected")
fakeClockNs = 200
assertEq(s5.handlePrimaryBarClick(mode: "edit", visiblePaused: false).action, "takeover", "s5.preReadyTakeoverAllowed")
fakeClockNs = 250
assertEq(s5.handlePrimaryBarClick(mode: "edit", visiblePaused: true).action, "rejected_not_ready", "s5.preReadyResumeRejected")
assertEq(s5.emitHandshakeReadyIfRunning({ h5.append($0) }) { ["event": "handshake_ready"] }, true, "s5.readySucceeds")
fakeClockNs = 300
assertEq(s5.handlePrimaryBarClick(mode: "edit", visiblePaused: true).action, "resume", "s5.postReadyResumeAllowed")
s5.flushHostEvents { h5.append($0) }
assertEq(h5.map { ($0["action"] as? String) ?? ($0["event"] as? String ?? "") }, ["native_start_confirmed", "takeover", "handshake_ready", "resume"], "s5.exactOrder")

// 6. relay2 Finding 1: Take over@100/2 -> Resume@200/3 -> syncCurrentObserverState()@300 MUST NOT replay stale pause!
resetFake(10)
let s6 = AssistControlState(initialUpstreamDeadlineNs: 10_000)
assertEq(s6.recordStartConfirmed(monotonicNs: 10, revocationSeq: 1), true, "s6.start")
var h6: [[String: Any]] = []
assertEq(s6.emitHandshakeReadyIfRunning({ h6.append($0) }) { ["event": "handshake_ready"] }, true, "s6.ready")
fakeClockNs = 100
assertEq(s6.handlePrimaryBarClick(mode: "edit", visiblePaused: false).action, "takeover", "s6.takeover")
fakeClockNs = 200
assertEq(s6.handlePrimaryBarClick(mode: "edit", visiblePaused: true).action, "resume", "s6.resume")
fakeClockNs = 300
assertEq(s6.syncCurrentObserverState(), false, "s6.noStaleReplayAfterResume")
s6.flushHostEvents { h6.append($0) }
assertEq(h6.map { ($0["action"] as? String) ?? ($0["event"] as? String ?? "") }, ["native_start_confirmed", "handshake_ready", "takeover", "resume"], "s6.noExtraPause")

// 7. relay2 Finding 2: Emergency Stop@100/2 arriving right before emitHandshakeReadyIfRunning MUST win and emit stop@100/2 (not 500)!
resetFake(10)
let s7 = AssistControlState(initialUpstreamDeadlineNs: 10_000)
assertEq(s7.recordStartConfirmed(monotonicNs: 10, revocationSeq: 1), true, "s7.start")
var h7: [[String: Any]] = []
s7.flushHostEvents { h7.append($0) }
simulateEmergencyChord(100)
fakeClockNs = 500
assertEq(s7.emitHandshakeReadyIfRunning({ h7.append($0) }) { ["event": "handshake_ready"] }, false, "s7.emergencyWinsOverReady")
assertEq(h7.count, 2, "s7.hostCount")
assertEq(h7[1]["action"] as? String ?? "", "stop", "s7.stopAction")
assertEq(h7[1]["monotonicNs"] as? String ?? "", "100", "s7.exactEmergencyTime100")
assertEq(h7[1]["revocationSeq"] as? UInt64 ?? 0, 2, "s7.exactEmergencySeq2")

// 8. relay2 Finding 3 (key-down-up): key down@100/2 + key up@250/3 preserves first pause@100/2 (not 250/3)!
resetFake(10)
let s8 = AssistControlState(initialUpstreamDeadlineNs: 10_000)
assertEq(s8.recordStartConfirmed(monotonicNs: 10, revocationSeq: 1), true, "s8.start")
var h8: [[String: Any]] = []
assertEq(s8.emitHandshakeReadyIfRunning({ h8.append($0) }) { ["event": "handshake_ready"] }, true, "s8.ready")
simulateObserverTargetKey(100)
simulateObserverTargetKey(250)
fakeClockNs = 500
assertEq(s8.syncCurrentObserverState(), true, "s8.obsPause")
s8.flushHostEvents { h8.append($0) }
assertEq(h8.count, 3, "s8.hostCount")
assertEq(h8[2]["action"] as? String ?? "", "observer_pause", "s8.obsAction")
assertEq(h8[2]["monotonicNs"] as? String ?? "", "100", "s8.firstPauseTime100")
assertEq(h8[2]["revocationSeq"] as? UInt64 ?? 0, 2, "s8.firstPauseSeq2")

// 9. relay2 Finding 3 (refusal-after-resume): observer_pause@100/2 -> Resume@200/3 -> edit-refusal takeover@250/4 emits 250/4 (not stale 100/200)!
resetFake(10)
let s9 = AssistControlState(initialUpstreamDeadlineNs: 10_000)
assertEq(s9.recordStartConfirmed(monotonicNs: 10, revocationSeq: 1), true, "s9.start")
var h9: [[String: Any]] = []
assertEq(s9.emitHandshakeReadyIfRunning({ h9.append($0) }) { ["event": "handshake_ready"] }, true, "s9.ready")
simulateObserverTargetKey(100)
assertEq(s9.syncCurrentObserverState(), true, "s9.firstPause")
fakeClockNs = 200
assertEq(s9.handlePrimaryBarClick(mode: "edit", visiblePaused: true).action, "resume", "s9.resume")
fakeClockNs = 250
assist_observer_trigger_takeover()
assertEq(s9.syncCurrentObserverState(), true, "s9.refusalPause")
s9.flushHostEvents { h9.append($0) }
assertEq(h9.count, 5, "s9.hostCount")
assertEq(h9[4]["action"] as? String ?? "", "observer_pause", "s9.refusalAction")
assertEq(h9[4]["monotonicNs"] as? String ?? "", "250", "s9.refusalTime250")
assertEq(h9[4]["revocationSeq"] as? UInt64 ?? 0, 4, "s9.refusalSeq4")

// 10. relay2 Finding 3 (stop-pending-observer): target key@100/2 + UI Stop@200/3 before poll emits observer_pause@100/2 THEN stop@200/3!
resetFake(10)
let s10 = AssistControlState(initialUpstreamDeadlineNs: 10_000)
assertEq(s10.recordStartConfirmed(monotonicNs: 10, revocationSeq: 1), true, "s10.start")
var h10: [[String: Any]] = []
assertEq(s10.emitHandshakeReadyIfRunning({ h10.append($0) }) { ["event": "handshake_ready"] }, true, "s10.ready")
simulateObserverTargetKey(100)
fakeClockNs = 200
assertEq(s10.requestStop(clean: true, emitToHost: true), true, "s10.stop")
s10.flushHostEvents { h10.append($0) }
assertEq(h10.count, 4, "s10.hostCount")
assertEq(h10[2]["action"] as? String ?? "", "observer_pause", "s10.priorPausePreserved")
assertEq(h10[2]["monotonicNs"] as? String ?? "", "100", "s10.priorPauseTime100")
assertEq(h10[2]["revocationSeq"] as? UInt64 ?? 0, 2, "s10.priorPauseSeq2")
assertEq(h10[3]["action"] as? String ?? "", "stop", "s10.stopFollows")
assertEq(h10[3]["monotonicNs"] as? String ?? "", "200", "s10.stopTime200")
assertEq(h10[3]["revocationSeq"] as? UInt64 ?? 0, 3, "s10.stopSeq3")

// 11. Opt-in observer_status telemetry is inert by default, deduplicates identical states, and emits bounded transitions!
resetFake(100)
let s11 = AssistControlState(initialUpstreamDeadlineNs: 10_000)
var t11: [[String: Any]] = []
s11.emitObserverStatusTransitionIfChanged(observerDisabled: false, observerDegradedOrStopped: false, editBlocked: false, controlGeneration: 1) { t11.append($0) }
assertEq(t11.count, 0, "s11.inertByDefault")
s11.setQualificationTelemetryEnabled(true)
s11.emitObserverStatusTransitionIfChanged(observerDisabled: false, observerDegradedOrStopped: false, editBlocked: false, controlGeneration: 1) { t11.append($0) }
s11.emitObserverStatusTransitionIfChanged(observerDisabled: false, observerDegradedOrStopped: false, editBlocked: false, controlGeneration: 1) { t11.append($0) }
assertEq(t11.count, 1, "s11.boundedDedup")
fakeClockNs = 200
s11.emitObserverStatusTransitionIfChanged(observerDisabled: false, observerDegradedOrStopped: true, editBlocked: true, controlGeneration: 2) { t11.append($0) }
assertEq(t11.count, 2, "s11.degradedTransitionEmitted")
assertEq(t11[1]["monotonicNs"] as? String ?? "", "200", "s11.ts200")
assertEq(t11[1]["observerDegradedOrStopped"] as? Bool ?? false, true, "s11.degradedTrue")

// 12. Diagnostic stopReason records first non-empty cause and ignores blank or subsequent overwrites,
//     and emitPostReadyEventIfRunning atomically blocks post-Stop outcome events!
resetFake(300)
let s12 = AssistControlState(initialUpstreamDeadlineNs: 10_000)
assertEq(s12.stopReason ?? "", "", "s12.initiallyNil")
s12.recordStopReason("   ")
assertEq(s12.stopReason ?? "", "", "s12.ignoresBlank")
s12.recordStopReason("upstream Tauri shell AX liveness deadline expired")
s12.recordStopReason("later secondary reason")
assertEq(s12.stopReason ?? "", "upstream Tauri shell AX liveness deadline expired", "s12.preservesFirst")
assertEq(s12.recordStartConfirmed(monotonicNs: 300, revocationSeq: 1), true, "s12.start")
var h12: [[String: Any]] = []
assertEq(s12.emitHandshakeReadyIfRunning({ h12.append($0) }) { ["event": "handshake_ready"] }, true, "s12.ready")
s12.emitPostReadyEventIfRunning({ h12.append($0) }, ["event": "ui_action_outcome", "ok": true])
assertEq(h12.count, 3, "s12.liveOutcomeEmitted")
assertEq(h12[2]["event"] as? String ?? "", "ui_action_outcome", "s12.liveOutcomeType")
fakeClockNs = 400
assertEq(s12.requestStop(clean: true, emitToHost: true), true, "s12.stop")
s12.emitPostReadyEventIfRunning({ h12.append($0) }, ["event": "ui_action_outcome", "ok": false])
assertEq(h12.count, 4, "s12.stopFlushedAndPostStopOutcomeSuppressed")
assertEq(h12[3]["action"] as? String ?? "", "stop", "s12.stopIsFinal")

// 13. Ownership-loss sets both stop_flag and ownership_lost_flag; pre-ready failure guard distinguishes it from clean user stop!
resetFake(500)
let s13 = AssistControlState(initialUpstreamDeadlineNs: 10_000)
s13.recordStopReason("upstream Tauri shell AX liveness deadline expired")
_ = s13.requestStop(clean: false)
var snap13 = AssistObserverSnapshot()
assist_observer_snapshot(&snap13)
assertEq(snap13.ownership_lost_flag, true, "s13.ownershipLostSet")
assertEq(snap13.stop_flag && !snap13.ownership_lost_flag, false, "s13.notSuppressedAsUserStop")

print("RELAY1_SWIFT_OK")
`
      const harnessPath = join(swiftDir, 'relay1_harness.swift')
      const harnessBin = join(swiftDir, 'relay1_harness')
      await writeFile(harnessPath, harnessSrc, 'utf8')
      const comp = spawnSync('/usr/bin/swiftc', ['-O', harnessPath, '-o', harnessBin], {
        encoding: 'utf8',
        timeout: 120_000,
      })
      expect(comp.status, comp.stderr).toBe(0)
      const run = spawnSync(harnessBin, [], { encoding: 'utf8', timeout: 10_000 })
      expect(run.status, run.stderr).toBe(0)
      expect(run.stdout.trim()).toBe('RELAY1_SWIFT_OK')
    } finally {
      await rm(swiftDir, { recursive: true, force: true })
    }
  }, 180_000)

  it('forbids sharingType = .none across native-assist sources, validates --highlight-window, and gates --pilot-sealed-policy', async () => {
    const swiftFiles = ['AssistUI.swift', 'CaptureMask.swift', 'DrawGeometry.swift', 'MacOSCompat.swift', 'SealedI18n.swift', 'main.swift']
    for (const file of swiftFiles) {
      const content = await readFile(join(REPO_ROOT, 'packages/experimental/desktop-operation/native-assist/swift', file), 'utf8')
      expect(content).not.toMatch(/sharingType\s*=\s*\.none/)
    }

    const pilotConflict1 = spawnSync(
      process.execPath,
      [BUILD_SCRIPT, '--out', '/tmp/unused', '--allow-test-harness', '--pilot-sealed-policy'],
      { encoding: 'utf8', timeout: 5_000 },
    )
    expect(pilotConflict1.status).not.toBe(0)
    expect(pilotConflict1.stderr).toContain('Cannot combine sealed policy flags with --allow-test-harness')

    const pilotConflict2 = spawnSync(
      process.execPath,
      [BUILD_SCRIPT, '--out', '/tmp/unused', '--readiness-diagnostic-sealed-policy', '--pilot-sealed-policy'],
      { encoding: 'utf8', timeout: 5_000 },
    )
    expect(pilotConflict2.status).not.toBe(0)
    expect(pilotConflict2.stderr).toContain('Cannot combine --readiness-diagnostic-sealed-policy with --pilot-sealed-policy')

    const invalidHl = spawnSync(prodHelperBin, ['--highlight-window', '--pid', '0', '--window-id', '0'], {
      encoding: 'utf8',
      timeout: 5_000,
    })
    expect(invalidHl.status).toBe(1)
    expect(JSON.parse(invalidHl.stdout.trim())).toEqual({ ok: false, error: 'invalid_pid_or_window_id' })

    const missingWinHl = spawnSync(prodHelperBin, ['--highlight-window', '--pid', String(process.pid), '--window-id', '99999999'], {
      encoding: 'utf8',
      timeout: 5_000,
    })
    expect(missingWinHl.status).toBe(1)
    expect(JSON.parse(missingWinHl.stdout.trim())).toMatchObject({ ok: false, error: 'window_not_found' })

    const probeOut = spawnSync(prodHelperBin, ['--probe', '--pid', String(process.pid)], {
      encoding: 'utf8',
      timeout: 5_000,
    })
    expect(probeOut.status).toBe(0)
    const probeParsed = JSON.parse(probeOut.stdout.trim()) as { ok: boolean; windows: unknown[]; documents: unknown[] }
    expect(probeParsed.ok).toBe(true)
    expect(Array.isArray(probeParsed.windows)).toBe(true)
    expect(Array.isArray(probeParsed.documents)).toBe(true)
  })

  it('sets SO_NOSIGPIPE on worker channel and preserves partial buffered frames across ASSIST_FRAME_RECV_TIMEOUT', async () => {
    const cDir = await mkdtemp(join(tmpdir(), 'dsh-assist-ipc-status-'))
    try {
      const harnessC = join(cDir, 'ipc_status_test.c')
      const harnessBin = join(cDir, 'ipc_status_test')
      const coreDir = join(REPO_ROOT, 'packages/experimental/desktop-operation/native-assist/core')
      const src = `
#include <assert.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>
#include "assist_core.h"

int main(void) {
  int h_sock = -1, w_sock = -1, s_r = -1, s_w = -1;
  assert(assist_create_worker_channel(&h_sock, &w_sock, &s_r, &s_w));

  int opt_h = 0, opt_w = 0;
  socklen_t opt_len = sizeof(opt_h);
  assert(getsockopt(h_sock, SOL_SOCKET, SO_NOSIGPIPE, &opt_h, &opt_len) == 0 && opt_h == 1);
  opt_len = sizeof(opt_w);
  assert(getsockopt(w_sock, SOL_SOCKET, SO_NOSIGPIPE, &opt_w, &opt_len) == 0 && opt_w == 1);

  /* Send header split across two writes to verify ASSIST_FRAME_RECV_TIMEOUT keeps partial state! */
  const char *body = "{\\"op\\":\\"worker_ready\\"}";
  uint32_t plen = (uint32_t)strlen(body);
  uint8_t frame[18 + 64];
  memcpy(frame, "OCFR", 4);
  uint64_t seq = 2;
  for (int i = 0; i < 8; i++) frame[4 + i] = (uint8_t)((seq >> (56 - i * 8)) & 0xff);
  frame[12] = 0;
  frame[13] = (uint8_t)ASSIST_FRAME_TYPE_JSON;
  frame[14] = (uint8_t)((plen >> 24) & 0xff);
  frame[15] = (uint8_t)((plen >> 16) & 0xff);
  frame[16] = (uint8_t)((plen >> 8) & 0xff);
  frame[17] = (uint8_t)(plen & 0xff);
  memcpy(frame + 18, body, plen);

  assert(write(w_sock, frame, 10) == 10);
  AssistFrameReadState st;
  memset(&st, 0, sizeof(st));
  uint16_t ft = 0;
  uint8_t *out_p = NULL;
  uint32_t out_len = 0;
  AssistFrameRecvStatus r1 = assist_recv_frame_wakeable_buffered_status(h_sock, -1, 2, &st, &ft, &out_p, &out_len, 40);
  assert(r1 == ASSIST_FRAME_RECV_TIMEOUT);
  assert(st.hdr_read == 10);

  assert(write(w_sock, frame + 10, 12) == 12);
  AssistFrameRecvStatus r2 = assist_recv_frame_wakeable_buffered_status(h_sock, -1, 2, &st, &ft, &out_p, &out_len, 40);
  assert(r2 == ASSIST_FRAME_RECV_TIMEOUT);
  assert(st.hdr_read == 18 && st.payload_read == 4);

  size_t rem = (18 + plen) - 22;
  assert(write(w_sock, frame + 22, rem) == (ssize_t)rem);
  AssistFrameRecvStatus r3 = assist_recv_frame_wakeable_buffered_status(h_sock, -1, 2, &st, &ft, &out_p, &out_len, 200);
  assert(r3 == ASSIST_FRAME_RECV_OK);
  assert(ft == ASSIST_FRAME_TYPE_JSON);
  assert(out_len == plen && memcmp(out_p, body, plen) == 0);
  assist_free_buffer(out_p);

  close(w_sock);
  AssistFrameRecvStatus r4 = assist_recv_frame_wakeable_buffered_status(h_sock, -1, 3, &st, &ft, &out_p, &out_len, 50);
  assert(r4 == ASSIST_FRAME_RECV_CLOSED_OR_INVALID);

  close(h_sock);
  close(s_r);
  close(s_w);
  printf("IPC_STATUS_OK\\n");
  return 0;
}
`
      await writeFile(harnessC, src, 'utf8')
      const comp = spawnSync('/usr/bin/clang', [
        '-O2',
        `-I${coreDir}`,
        join(coreDir, 'assist_ipc.c'),
        harnessC,
        '-framework', 'CoreFoundation',
        '-framework', 'Security',
        '-o', harnessBin,
      ], { encoding: 'utf8', timeout: 60_000 })
      expect(comp.status, comp.stderr).toBe(0)
      const run = spawnSync(harnessBin, [], { encoding: 'utf8', timeout: 10_000 })
      expect(run.status, run.stderr).toBe(0)
      expect(run.stdout.trim()).toBe('IPC_STATUS_OK')
    } finally {
      await rm(cDir, { recursive: true, force: true })
    }
  }, 90_000)
})
