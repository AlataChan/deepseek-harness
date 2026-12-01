/**
 * Keyless unit tests for Stage 0 artifact inspection, PE header parsing,
 * license/AGPL rejection, 15 MB installer delta evaluation, and unchanged
 * desktop-operation defaults.
 */
import { describe, expect, it } from 'vitest'
import { Config as DesktopOperationConfig } from '../src/index.ts'
import { isDesktopOperationPlatform } from '../src/platform.ts'
import {
  DEEPSEEK_MAX_TOOL_NAME_LENGTH,
  evaluateInstallerSizeBudget,
  inspectPeBinary,
  INSTALLER_DELTA_BUDGET_DECIMAL_BYTES,
  PINNED_STAGE0_ARTIFACTS,
  scanDisallowedLicenseArtifacts,
  summarizeCatalogMetrics,
  summarizeLatencySamples,
} from './stage0/artifact-inspector.ts'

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
    expect(PINNED_STAGE0_ARTIFACTS.agentDesktopDarwinArm64?.sha256).toBe(
      '219813428bb1ad8decae172faed05c5964a2415170df402e2786ccfa6452ba82',
    )
    expect(PINNED_STAGE0_ARTIFACTS.cuaDriverDarwinUniversalBinary?.sha256).toBe(
      'aaaa29538fe7b1f103afb4eddeefe2dc137690f91f8074e333cfe0e76b49918d',
    )
    expect(PINNED_STAGE0_ARTIFACTS.cuaDriverWin64Binary?.sha256).toBe(
      '9db2096df8d80da4e73ffb797947dcdfab2a362faddd9d1b77682c77aace5aa9',
    )

    // Stage 0 makes no product default change: macOS arm64 only, unchanged config defaults.
    expect(isDesktopOperationPlatform('darwin', 'arm64')).toBe(true)
    expect(isDesktopOperationPlatform('win32', 'x64')).toBe(false)
    expect(isDesktopOperationPlatform('darwin', 'x64')).toBe(false)
    expect(DesktopOperationConfig({})).toEqual({
      appDataDirectory: '',
      assetDirectory: '',
      statusTimeoutMs: 5000,
    })
  })
})
