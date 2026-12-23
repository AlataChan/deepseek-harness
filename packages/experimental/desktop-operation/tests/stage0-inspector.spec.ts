/**
 * Keyless unit tests for Stage 0 pinned binary digest enforcement, PE header parsing,
 * disallowed-component screening, 15 MB size-budget evaluation, leased permission-probe
 * observation validation, and unchanged desktop-operation defaults.
 */
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Config as DesktopOperationConfig } from '../src/index.ts'
import { SHARED_DESKTOP_LEASE_HELD } from '../src/lease.ts'
import { isDesktopOperationPlatform } from '../src/platform.ts'
import {
  DEEPSEEK_MAX_TOOL_NAME_LENGTH,
  evaluateInstallerSizeBudget,
  inspectPeBinary,
  INSTALLER_DELTA_BUDGET_DECIMAL_BYTES,
  parsePsProcessTable,
  PINNED_STAGE0_ARTIFACTS,
  PINNED_STAGE0_BINARIES,
  scanDisallowedLicenseArtifacts,
  summarizeCatalogMetrics,
  summarizeLatencySamples,
  validatePermissionProbeObservation,
  verifyPinnedArchiveBytes,
  verifyPinnedBinaryBytes,
} from './stage0/artifact-inspector.ts'
import { runStage0Qualification, verifyStage0InputFiles } from './stage0/stage0-harness.ts'

/** Build a minimal synthetic PE32+ image for cross-platform parser tests. */
function makeSyntheticPe64(options: {
  readonly subsystem: number
  readonly imports: readonly string[]
  readonly authenticodeBytes: number
}): Uint8Array {
  const peOffset = 0x80
  const optionalHeaderSize = 0xf0
  const sectionTableOffset = peOffset + 24 + optionalHeaderSize
  const textRawOffset = 0x400
  const textVirtualAddress = 0x1000
  const importDirRelOffset = 0
  const stringBaseRelOffset = (options.imports.length + 1) * 20
  const nameOffsets: number[] = []
  let cursor = stringBaseRelOffset
  for (const dll of options.imports) {
    nameOffsets.push(cursor)
    cursor += Buffer.byteLength(dll, 'ascii') + 1
  }
  const textSize = Math.max(0x200, Math.ceil(cursor / 0x200) * 0x200)
  const certOffset = textRawOffset + textSize
  const totalBytes = certOffset + options.authenticodeBytes
  const bytes = new Uint8Array(totalBytes)
  const view = new DataView(bytes.buffer)

  // DOS header ("MZ" + e_lfanew).
  bytes[0] = 0x4d
  bytes[1] = 0x5a
  view.setUint32(0x3c, peOffset, true)

  // PE signature + COFF header (x86_64, 1 section).
  bytes[peOffset] = 0x50
  bytes[peOffset + 1] = 0x45
  view.setUint16(peOffset + 4, 0x8664, true)
  view.setUint16(peOffset + 6, 1, true)
  view.setUint16(peOffset + 20, optionalHeaderSize, true)

  // Optional header (PE32+).
  const opt = peOffset + 24
  view.setUint16(opt, 0x20b, true)
  view.setUint16(opt + 68, options.subsystem, true)
  const dd = opt + 112
  if (options.imports.length > 0) {
    view.setUint32(dd + 8, textVirtualAddress + importDirRelOffset, true)
    view.setUint32(dd + 12, (options.imports.length + 1) * 20, true)
  }
  if (options.authenticodeBytes > 0) {
    view.setUint32(dd + 4 * 8, certOffset, true)
    view.setUint32(dd + 4 * 8 + 4, options.authenticodeBytes, true)
  }

  // Section header ".text".
  view.setUint32(sectionTableOffset + 8, textSize, true)
  view.setUint32(sectionTableOffset + 12, textVirtualAddress, true)
  view.setUint32(sectionTableOffset + 16, textSize, true)
  view.setUint32(sectionTableOffset + 20, textRawOffset, true)

  // Import directory entries + ASCII DLL names.
  for (let index = 0; index < options.imports.length; index += 1) {
    const entryOff = textRawOffset + importDirRelOffset + index * 20
    const nameRel = nameOffsets[index]!
    view.setUint32(entryOff + 12, textVirtualAddress + nameRel, true)
    view.setUint32(entryOff + 16, textVirtualAddress + 0x180, true)
    const encoded = Buffer.from(`${options.imports[index]!}\0`, 'ascii')
    bytes.set(encoded, textRawOffset + nameRel)
  }

  return bytes
}

describe('Stage 0 artifact inspector', () => {
  it('parses PE32+ console subsystem, DLL imports, and Authenticode signature presence', () => {
    const signedCui = makeSyntheticPe64({
      subsystem: 3,
      imports: ['KERNEL32.dll', 'user32.dll', 'oleacc.dll'],
      authenticodeBytes: 15_688,
    })
    const summary = inspectPeBinary(signedCui)
    expect(summary).toEqual({
      bytes: signedCui.byteLength,
      machine: 'x86_64',
      peFormat: 'PE32+',
      subsystem: 'WINDOWS_CUI',
      imports: ['KERNEL32.dll', 'user32.dll', 'oleacc.dll'],
      hasAuthenticodeTable: true,
      authenticodeTableBytes: 15_688,
    })

    const unsignedGui = makeSyntheticPe64({
      subsystem: 2,
      imports: [],
      authenticodeBytes: 0,
    })
    expect(inspectPeBinary(unsignedGui)).toMatchObject({
      subsystem: 'WINDOWS_GUI',
      imports: [],
      hasAuthenticodeTable: false,
      authenticodeTableBytes: 0,
    })
  })

  it('rejects non-PE input bytes', () => {
    expect(() => inspectPeBinary(new Uint8Array([0x7f, 0x45, 0x4c, 0x46]))).toThrow(/MZ\/PE/)
  })

  it('rejects cua-perception, OmniParser, AGPL text, and Candidate-B MPL-2.0 runtime in Candidate-A mode', () => {
    const clean = scanDisallowedLicenseArtifacts(['cua-driver', 'LICENSE', 'PIN.json'])
    expect(clean).toEqual([])

    const dirtyFixture = scanDisallowedLicenseArtifacts(
      [
        'cua-driver',
        'cua-perception/omniparser.onnx',
        'cua_driver_node_runtime.node',
        'LICENSE.txt',
      ],
      {
        textContents: new Map([
          ['LICENSE.txt', 'GNU Affero General Public License v3.0 (AGPL-3.0-only)'],
        ]),
      },
    )
    expect(dirtyFixture).toEqual(
      expect.arrayContaining([
        { entry: 'cua-perception/omniparser.onnx', rule: 'cua-perception' },
        { entry: 'cua-perception/omniparser.onnx', rule: 'omniparser' },
        { entry: 'cua_driver_node_runtime.node', rule: 'mpl-node-runtime' },
        { entry: 'LICENSE.txt', rule: 'copyleft-license' },
      ]),
    )

    const allowedMpl = scanDisallowedLicenseArtifacts(['cua_driver_node_runtime.node'], {
      allowMplNodeRuntime: true,
    })
    expect(allowedMpl).toEqual([])
  })

  it('evaluates the 15 MB compressed installer delta threshold accurately', () => {
    expect(evaluateInstallerSizeBudget(12_456_792)).toEqual({
      compressedBytes: 12_456_792,
      thresholdBytes: INSTALLER_DELTA_BUDGET_DECIMAL_BYTES,
      deliveryMode: 'offline-bundled',
      headroomBytes: 2_543_208,
    })
    expect(evaluateInstallerSizeBudget(27_601_087)).toEqual({
      compressedBytes: 27_601_087,
      thresholdBytes: INSTALLER_DELTA_BUDGET_DECIMAL_BYTES,
      deliveryMode: 'lazy-prepared',
      headroomBytes: -12_601_087,
    })
    expect(evaluateInstallerSizeBudget(15_000_000).deliveryMode).toBe('offline-bundled')
    expect(evaluateInstallerSizeBudget(15_000_001).deliveryMode).toBe('lazy-prepared')
  })

  it('summarizes latency samples and MCP tool catalog footprint', () => {
    expect(summarizeLatencySamples([47, 26.9, 27.7, 26.1, 25.5])).toEqual({
      samplesMs: [47, 26.9, 27.7, 26.1, 25.5],
      minMs: 25.5,
      medianMs: 26.9,
      maxMs: 47,
      meanMs: 30.6,
    })
    expect(summarizeLatencySamples([10, 20, 30, 40]).medianMs).toBe(25)
    expect(() => summarizeLatencySamples([])).toThrow(/must not be empty/)

    const oversized = `mcp__cua-driver__${'x'.repeat(DEEPSEEK_MAX_TOOL_NAME_LENGTH)}`
    const metrics = summarizeCatalogMetrics(
      [
        { name: 'mcp__cua-driver__get_window_state', description: 'Capture window', parameters: { type: 'object' } },
        { name: 'mcp__cua-driver__replay_trajectory', description: 'Replay', parameters: { type: 'object' } },
        { name: 'mcp__cua-driver__install_ffmpeg', description: 'FFmpeg', parameters: { type: 'object' } },
        { name: 'mcp__cua-driver__check_for_update', description: 'Update', parameters: { type: 'object' } },
        { name: 'mcp__cua-driver__browser_click', description: 'Click', parameters: { type: 'object' } },
        { name: oversized, description: 'Too long', parameters: { type: 'object' } },
      ],
      'Server instructions text',
    )
    expect(metrics.toolCount).toBe(6)
    expect(metrics.hasRunSteps).toBe(false)
    expect(metrics.hasDesktopBatch).toBe(false)
    expect(metrics.hasReplayTrajectory).toBe(true)
    expect(metrics.hasInstallFfmpeg).toBe(true)
    expect(metrics.hasCheckForUpdate).toBe(true)
    expect(metrics.browserToolCount).toBe(1)
    expect(metrics.oversizedToolNames).toEqual([oversized])
    expect(metrics.serverInstructionsBytes).toBe(Buffer.byteLength('Server instructions text', 'utf8'))
  })

  it('pins Stage 0 digests and leaves desktop-operation product defaults unchanged', () => {
    expect(PINNED_STAGE0_ARTIFACTS.agentDesktopDarwinArm64.sha256).toBe(
      '219813428bb1ad8decae172faed05c5964a2415170df402e2786ccfa6452ba82',
    )
    expect(PINNED_STAGE0_ARTIFACTS.cuaDriverDarwinUniversalBinary.sha256).toBe(
      'aaaa29538fe7b1f103afb4eddeefe2dc137690f91f8074e333cfe0e76b49918d',
    )
    expect(PINNED_STAGE0_ARTIFACTS.cuaDriverWin64Binary.sha256).toBe(
      '9db2096df8d80da4e73ffb797947dcdfab2a362faddd9d1b77682c77aace5aa9',
    )
    expect(PINNED_STAGE0_BINARIES.agentDesktop[0]?.sha256).toBe(
      'dec75e0bba0d1f9b589bdb88188770ad1a199cde9e02cf0a5b94175491f738e9',
    )
    expect(PINNED_STAGE0_BINARIES.agentDesktopHelper[0]?.sha256).toBe(
      '4a795a40ba7fc93b726b0834342f0225779c30d83e28f1f219db479860c38a78',
    )
    expect(PINNED_STAGE0_BINARIES.cuaDriverMacos.map(entry => entry.variant)).toEqual([
      'darwin-universal',
      'darwin-arm64-thin',
      'darwin-x86_64-thin',
    ])
    expect(PINNED_STAGE0_BINARIES.cuaDriverWin64[0]?.sha256).toBe(
      'b67f6bf2f6066000c8efb809a49df34f88e51ac3bdf77e454c4da5fcc431fc22',
    )
    expect(PINNED_STAGE0_BINARIES.cuaDriverUiaWin64[0]?.sha256).toBe(
      '066c0ef4af907c183cb3a38d053b6648ea178b3a847e0e52557dca01ea529ee4',
    )

    // Release defaults remain 'agent-desktop' on macOS arm64 only until cutover gates pass.
    expect(isDesktopOperationPlatform('darwin', 'arm64')).toBe(true)
    expect(isDesktopOperationPlatform('win32', 'x64')).toBe(false)
    expect(isDesktopOperationPlatform('darwin', 'x64')).toBe(false)
    expect(DesktopOperationConfig()).toEqual({
      backend: 'agent-desktop',
      appDataDirectory: '',
      assetDirectory: '',
      statusTimeoutMs: 5000,
      assist: {},
    })
  })

  it('rejects wrong archive and executable bytes before executing supplied files', async () => {
    expect(() => verifyPinnedArchiveBytes('cuaDriverWin64Binary', new Uint8Array([1, 2, 3]))).toThrow(
      /pinned archive mismatch/,
    )
    expect(() => verifyPinnedBinaryBytes('cuaDriverMacos', new Uint8Array([0, 1, 2]), {
      label: 'fake-cua-driver',
      allowedVariants: ['darwin-universal', 'darwin-arm64-thin'],
    })).toThrow(/pinned binary digest mismatch for fake-cua-driver/)
    expect(() => verifyPinnedBinaryBytes('cuaDriverWin64', new Uint8Array([0x4d, 0x5a]))).toThrow(
      /pinned binary digest mismatch for cuaDriverWin64/,
    )

    const tempDir = await mkdtemp(join(tmpdir(), 'stage0-neg-digest-'))
    try {
      const adDir = join(tempDir, 'agent-desktop')
      const winDir = join(tempDir, 'win64')
      const marker = join(tempDir, 'EXECUTED_MARKER')
      await mkdir(adDir, { recursive: true })
      await mkdir(winDir, { recursive: true })

      const trapScript = `#!/bin/sh\necho executed > "${marker}"\nexit 0\n`
      for (const file of [
        join(adDir, 'agent-desktop'),
        join(adDir, 'agent-desktop-macos-helper'),
        join(tempDir, 'cua-driver'),
      ]) {
        await writeFile(file, trapScript, 'utf8')
        await chmod(file, 0o755)
      }
      await writeFile(join(winDir, 'cua-driver.exe'), 'not-the-pinned-exe', 'utf8')
      await writeFile(join(winDir, 'cua-driver-uia.exe'), 'not-the-pinned-uia', 'utf8')

      await expect(
        verifyStage0InputFiles({
          agentDesktopDir: adDir,
          cuaDriverBin: join(tempDir, 'cua-driver'),
          cuaWin64Dir: winDir,
        }),
      ).rejects.toThrow(/pinned binary digest mismatch/)

      if (process.platform === 'darwin' && process.arch === 'arm64') {
        await expect(
          runStage0Qualification({
            agentDesktopDir: adDir,
            cuaDriverBin: join(tempDir, 'cua-driver'),
            cuaWin64Dir: winDir,
            coldStartRuns: 1,
            skipGuiFixtures: true,
          }),
        ).rejects.toThrow(/pinned binary digest mismatch/)
      }

      // None of the tampered executables may have been spawned.
      expect(existsSync(marker)).toBe(false)
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it('validates leased permission-probe observations and fails loud on missing PID, unleased parent, or unknown focus', () => {
    const lockPath = '/tmp/stage0-test/cold-cua.lock'
    const cuaBin = '/opt/stage0/cua-driver'
    const psOutput = [
      '  100     1 /usr/local/bin/node --import tsx/esm /repo/supervisor.ts --lock /tmp/stage0-test/cold-cua.lock --binary /opt/stage0/cua-driver -- mcp --direct',
      '  200   100 /opt/stage0/cua-driver mcp --direct',
      '  300     1 /Applications/FocusHolder.app/Contents/MacOS/FocusHolder',
    ].join('\n')
    const table = parsePsProcessTable(psOutput)
    expect(table).toHaveLength(3)
    expect(() => parsePsProcessTable('   \n  ')).toThrow(/zero valid entries/)

    const baseInput = {
      elapsedMs: 24.5,
      isError: false,
      accessibility: true,
      screenRecording: true,
      attribution: 'host',
      directRuntime: true,
      driverPid: 200,
      lockPath,
      cuaDriverPaths: [cuaBin],
      processTableDuringProbe: table,
      frontmostPidBefore: 300,
      frontmostPidAfter: 300,
      probeHoldsLease: true,
      contendingSupervisorPid: 400,
      contentionExitCode: 2,
      contentionStderr: SHARED_DESKTOP_LEASE_HELD,
      processTableDuringContention: [
        ...table,
        {
          pid: 400,
          ppid: 1,
          command: '/usr/local/bin/node --import tsx/esm /repo/supervisor.ts --lock /tmp/stage0-test/cold-cua.lock --binary /opt/stage0/cua-driver -- mcp --direct',
        },
      ],
    }

    const grantedObservation = validatePermissionProbeObservation(baseInput)
    expect(grantedObservation).toMatchObject({
      ok: true,
      leasedThroughSupervisor: true,
      supervisorPid: 100,
      driverPid: 200,
      driverChildPids: [],
      activeDriverPidsDuringProbe: [200],
      activeDriverPidsDuringContention: [200],
      contendingSupervisorChildPids: [],
      noSecondDriverDuringContention: true,
      probeHoldsLease: true,
      contentionExitCode: 2,
      frontmostPidUnchanged: true,
      tccGrantState: 'both-granted',
      hostAlreadyGrantedTcc: true,
      ungrantedTccBehaviorVerified: false,
    })
    expect(grantedObservation.tccBehaviorNote).toMatch(/cannot establish ungranted macOS TCC/i)

    // Partial and full denial must still report ungranted TCC prompt-suppression as unverified
    // even when frontmostPidBefore === frontmostPidAfter, because PID polling cannot prove absence of OS prompts.
    for (const deniedCase of [
      { accessibility: true, screenRecording: false, expectedState: 'partial-grant' },
      { accessibility: false, screenRecording: true, expectedState: 'partial-grant' },
      { accessibility: false, screenRecording: false, expectedState: 'both-denied' },
    ] as const) {
      const deniedObservation = validatePermissionProbeObservation({
        ...baseInput,
        accessibility: deniedCase.accessibility,
        screenRecording: deniedCase.screenRecording,
      })
      expect(deniedObservation.tccGrantState).toBe(deniedCase.expectedState)
      expect(deniedObservation.hostAlreadyGrantedTcc).toBe(false)
      expect(deniedObservation.frontmostPidUnchanged).toBe(true)
      expect(deniedObservation.ungrantedTccBehaviorVerified).toBe(false)
      expect(deniedObservation.tccBehaviorNote).toMatch(/remains unverified without direct OS prompt evidence/i)
    }

    const secondDriverObservation = validatePermissionProbeObservation({
      ...baseInput,
      processTableDuringContention: [
        ...baseInput.processTableDuringContention,
        { pid: 401, ppid: 400, command: '/opt/stage0/cua-driver mcp --direct' },
      ],
    })
    expect(secondDriverObservation.noSecondDriverDuringContention).toBe(false)
    expect(secondDriverObservation.activeDriverPidsDuringContention).toEqual([200, 401])
    expect(secondDriverObservation.contendingSupervisorChildPids).toEqual([401])

    expect(() => validatePermissionProbeObservation({ ...baseInput, driverPid: undefined })).toThrow(/source\.pid/)
    expect(() => validatePermissionProbeObservation({ ...baseInput, frontmostPidBefore: null })).toThrow(/frontmost/)
    expect(() => validatePermissionProbeObservation({ ...baseInput, accessibility: undefined })).toThrow(/accessibility/)
    expect(() => validatePermissionProbeObservation({
      ...baseInput,
      processTableDuringProbe: [{ pid: 100, ppid: 1, command: '/usr/local/bin/node /repo/other.ts' }],
    })).toThrow(/reported driver PID 200 was not found/)
    expect(() => validatePermissionProbeObservation({
      ...baseInput,
      processTableDuringProbe: [
        { pid: 100, ppid: 1, command: '/usr/local/bin/node /repo/direct-client.ts' },
        { pid: 200, ppid: 100, command: '/opt/stage0/cua-driver mcp --direct' },
      ],
    })).toThrow(/did not run under a leased supervisor/)
  })
})
