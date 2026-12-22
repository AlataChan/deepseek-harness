import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..')
const BUILD_SCRIPT = join(REPO_ROOT, 'scripts/build-assist-helper.mjs')
const NATIVE_ASSIST_DIR = join(REPO_ROOT, 'packages/experimental/desktop-operation/native-assist')

const isMacArm64 = process.platform === 'darwin' && process.arch === 'arm64'

describe.runIf(isMacArm64)('octopus native masked-view delivery and deterministic masking (macOS arm64)', () => {
  let workDir = ''

  beforeAll(async () => {
    workDir = await mkdtemp(join(tmpdir(), 'octopus-assist-native-mask-'))
  })

  afterAll(async () => {
    if (workDir) await rm(workDir, { recursive: true, force: true })
  })

  it('compiles production native helper cleanly, ad-hoc signs it, and passes --self-test-capture-mask', () => {
    const prodDir = join(workDir, 'prod')
    const prodBuild = spawnSync(process.execPath, [BUILD_SCRIPT, '--out', prodDir], {
      encoding: 'utf8',
      timeout: 180_000,
    })
    expect(prodBuild.status, prodBuild.stderr || prodBuild.stdout).toBe(0)
    const prodHelperBin = join(prodDir, 'octopus-assist-helper')
    expect(spawnSync('/usr/bin/codesign', ['--force', '--sign', '-', '--timestamp=none', prodHelperBin]).status).toBe(0)
    expect(spawnSync('/usr/bin/codesign', ['--verify', '--strict', prodHelperBin]).status).toBe(0)

    const selfTest = spawnSync(prodHelperBin, ['--self-test-capture-mask'], { encoding: 'utf8', timeout: 15_000 })
    expect(selfTest.status, selfTest.stderr || selfTest.stdout).toBe(0)
    const parsed = JSON.parse(selfTest.stdout.trim()) as {
      ok: boolean
      maskAlignment: { exposedPatternPixels: number; unmappableRejected: boolean }
    }
    expect(parsed.ok).toBe(true)
    expect(parsed.maskAlignment.exposedPatternPixels).toBe(0)
    expect(parsed.maskAlignment.unmappableRejected).toBe(true)
  }, 240_000)

  it('compiles test-harness native helper cleanly and verifies ad-hoc signature', () => {
    const harnessDir = join(workDir, 'harness')
    const harnessBuild = spawnSync(process.execPath, [BUILD_SCRIPT, '--out', harnessDir, '--allow-test-harness'], {
      encoding: 'utf8',
      timeout: 180_000,
    })
    expect(harnessBuild.status, harnessBuild.stderr || harnessBuild.stdout).toBe(0)
    const harnessHelperBin = join(harnessDir, 'octopus-assist-helper')
    expect(spawnSync('/usr/bin/codesign', ['--force', '--sign', '-', '--timestamp=none', harnessHelperBin]).status).toBe(0)
    expect(spawnSync('/usr/bin/codesign', ['--verify', '--strict', harnessHelperBin]).status).toBe(0)
  }, 240_000)

  it('compiles real CaptureMask.swift and verifies exact pixel/layout continuity, safe numeric limits, completeness, pre-dispatch handoff, and synthetic pixel masking', async () => {
    const coreDir = join(NATIVE_ASSIST_DIR, 'core')
    const swiftDir = join(NATIVE_ASSIST_DIR, 'swift')
    const ipcObj = join(workDir, 'assist_ipc_mask.o')
    const axObj = join(workDir, 'assist_ax_mask.o')
    const runnerSwift = join(workDir, 'main.swift')
    const runnerBin = join(workDir, 'mask_runner')

    const cIpc = spawnSync('clang', ['-O3', '-Wall', '-Wextra', '-Werror', '-arch', 'arm64', '-c', join(coreDir, 'assist_ipc.c'), '-o', ipcObj], {
      encoding: 'utf8',
    })
    expect(cIpc.status, cIpc.stderr).toBe(0)
    const cAx = spawnSync('clang', ['-O3', '-Wall', '-Wextra', '-Werror', '-fobjc-arc', '-arch', 'arm64', '-c', join(coreDir, 'assist_ax.m'), '-o', axObj], {
      encoding: 'utf8',
    })
    expect(cAx.status, cAx.stderr).toBe(0)

    await writeFile(runnerSwift, String.raw`
import CoreGraphics
import Foundation
import ImageIO

func fail(_ msg: String) -> Never {
  fputs("FAIL: \(msg)\n", stderr)
  exit(1)
}

func assertTrue(_ cond: Bool, _ msg: String) {
  if !cond { fail(msg) }
}

func parseJsonObj(_ raw: String) -> [String: Any] {
  guard let data = raw.data(using: .utf8),
        let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
  else { fail("failed to parse JSON: \(raw)") }
  return obj
}

func makeSyntheticWindowImage(
  winX: Double,
  winY: Double,
  offX: Double,
  offY: Double,
  contentW: Double,
  contentH: Double,
  scale: Double,
  cue: CGRect,
  redRects: [CaptureMask.MaskRect],
  extraPixelW: Int = 0,
  extraPixelH: Int = 0
) -> CGImage {
  let outW = Int(round(contentW * scale)) + extraPixelW
  let outH = Int(round(contentH * scale)) + extraPixelH
  let cs = CGColorSpaceCreateDeviceRGB()
  guard let ctx = CGContext(
    data: nil,
    width: outW,
    height: outH,
    bitsPerComponent: 8,
    bytesPerRow: outW * 4,
    space: cs,
    bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
  ) else { fail("CGContext creation failed") }

  /* Yellow background outside the static visual cue (proves minimal crop never leaks outside cue). */
  ctx.setFillColor(red: 1.0, green: 1.0, blue: 0.0, alpha: 1.0)
  ctx.fill(CGRect(x: 0, y: 0, width: outW, height: outH))

  /* Paint static visual cue: TOP half blue (R=0,G=40,B=240), BOTTOM half green (R=0,G=220,B=40) in AX top-left coordinates. */
  let cueMinX = (Double(cue.origin.x) - winX - offX) * scale
  let cueMinY = (Double(cue.origin.y) - winY - offY) * scale
  let cueMaxX = (Double(cue.maxX) - winX - offX) * scale
  let cueMaxY = (Double(cue.maxY) - winY - offY) * scale
  let cueMidY = (cueMinY + cueMaxY) / 2.0

  ctx.setFillColor(red: 0.0, green: 40.0 / 255.0, blue: 240.0 / 255.0, alpha: 1.0)
  ctx.fill(CGRect(x: cueMinX, y: Double(outH) - cueMidY, width: cueMaxX - cueMinX, height: cueMidY - cueMinY))

  ctx.setFillColor(red: 0.0, green: 220.0 / 255.0, blue: 40.0 / 255.0, alpha: 1.0)
  ctx.fill(CGRect(x: cueMinX, y: Double(outH) - cueMaxY, width: cueMaxX - cueMinX, height: cueMaxY - cueMidY))

  /* Paint protected red sentinel patterns (R=255, G=0, B=0) at exact fractional coordinates. */
  ctx.setFillColor(red: 1.0, green: 0.0, blue: 0.0, alpha: 1.0)
  for r in redRects {
    let minX = (r.x - winX - offX) * scale
    let minY = (r.y - winY - offY) * scale
    let maxX = (r.x + r.width - winX - offX) * scale
    let maxY = (r.y + r.height - winY - offY) * scale
    if maxX <= 0 || maxY <= 0 || minX >= Double(outW) || minY >= Double(outH) { continue }
    let flippedY = Double(outH) - maxY
    ctx.fill(CGRect(x: minX, y: flippedY, width: maxX - minX, height: maxY - minY))
  }

  guard let img = ctx.makeImage() else { fail("makeImage failed") }
  return img
}

struct DecodedAudit {
  let width: Int
  let height: Int
  let redPixels: Int
  let yellowPixels: Int
  let blueTopPixels: Int
  let greenTopPixels: Int
  let blueBottomPixels: Int
  let greenBottomPixels: Int
}

func auditDecodedPNG(_ pngData: Data) -> DecodedAudit {
  guard let src = CGImageSourceCreateWithData(pngData as CFData, nil),
        let img = CGImageSourceCreateImageAtIndex(src, 0, nil)
  else { fail("PNG decode failed") }
  let w = img.width
  let h = img.height
  var bytes = [UInt8](repeating: 0, count: w * h * 4)
  let cs = CGColorSpaceCreateDeviceRGB()
  guard let ctx = CGContext(
    data: &bytes,
    width: w,
    height: h,
    bitsPerComponent: 8,
    bytesPerRow: w * 4,
    space: cs,
    bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
  ) else { fail("audit CGContext failed") }
  ctx.draw(img, in: CGRect(x: 0, y: 0, width: w, height: h))

  var red = 0, yellow = 0, blueTop = 0, greenTop = 0, blueBot = 0, greenBot = 0
  let midRow = h / 2
  for row in 0..<h {
    for col in 0..<w {
      let off = (row * w + col) * 4
      let r = bytes[off], g = bytes[off + 1], b = bytes[off + 2]
      if r > 200 && g < 50 && b < 50 { red += 1 }
      if r > 200 && g > 200 && b < 50 { yellow += 1 }
      if r < 50 && g < 80 && b > 180 {
        if row < midRow { blueTop += 1 } else { blueBot += 1 }
      }
      if r < 50 && g > 170 && b < 80 {
        if row < midRow { greenTop += 1 } else { greenBot += 1 }
      }
    }
  }
  return DecodedAudit(
    width: w,
    height: h,
    redPixels: red,
    yellowPixels: yellow,
    blueTopPixels: blueTop,
    greenTopPixels: greenTop,
    blueBottomPixels: blueBot,
    greenBottomPixels: greenBot
  )
}

/* 1. Wire JSON request validation & Finding #4 overflow/precision numeric safety (no traps). */
do {
  let dNarrow = CaptureMask.validateObserveAppRequest(
    reqObj: parseJsonObj(#"{"op":"observe_app","imageLimits":{"maxCropBytes":65536,"maxCropPixels":65536}}"#),
    launchMaxCropBytes: 524288,
    launchMaxCropPixels: 1048576,
    effectiveImagePolicy: "masked"
  )
  assertTrue(dNarrow == .captureAllowed(limits: .init(maxCropBytes: 65536, maxCropPixels: 65536)), "narrowing imageLimits must succeed")

  let dExact = CaptureMask.validateObserveAppRequest(
    reqObj: parseJsonObj(#"{"op":"observe_app","imageLimits":{"maxCropBytes":524288,"maxCropPixels":1048576}}"#),
    launchMaxCropBytes: 524288,
    launchMaxCropPixels: 1048576,
    effectiveImagePolicy: "masked"
  )
  assertTrue(dExact == .captureAllowed(limits: .init(maxCropBytes: 524288, maxCropPixels: 1048576)), "exact imageLimits must succeed")

  let dWidenBytes = CaptureMask.validateObserveAppRequest(
    reqObj: parseJsonObj(#"{"op":"observe_app","imageLimits":{"maxCropBytes":524289,"maxCropPixels":65536}}"#),
    launchMaxCropBytes: 524288,
    launchMaxCropPixels: 1048576,
    effectiveImagePolicy: "masked"
  )
  assertTrue(dWidenBytes == .textOnly, "widening maxCropBytes must fall back to text-only")

  let dWidenPixels = CaptureMask.validateObserveAppRequest(
    reqObj: parseJsonObj(#"{"op":"observe_app","imageLimits":{"maxCropBytes":65536,"maxCropPixels":1048577}}"#),
    launchMaxCropBytes: 524288,
    launchMaxCropPixels: 1048576,
    effectiveImagePolicy: "masked"
  )
  assertTrue(dWidenPixels == .textOnly, "widening maxCropPixels must fall back to text-only")

  /* Overflowing & imprecise JSON numeric limits MUST fail closed to .textOnly with ZERO traps! */
  let overflowCases = [
    #"{"op":"observe_app","imageLimits":{"maxCropBytes":9223372036854775807,"maxCropPixels":65536}}"#,
    #"{"op":"observe_app","imageLimits":{"maxCropBytes":9223372036854775808,"maxCropPixels":65536}}"#,
    #"{"op":"observe_app","imageLimits":{"maxCropBytes":18446744073709551615,"maxCropPixels":65536}}"#,
    #"{"op":"observe_app","imageLimits":{"maxCropBytes":9007199254740993,"maxCropPixels":65536}}"#,
    #"{"op":"observe_app","imageLimits":{"maxCropBytes":1e300,"maxCropPixels":65536}}"#,
    #"{"op":"observe_app","imageLimits":{"maxCropBytes":-9223372036854775808,"maxCropPixels":65536}}"#,
    #"{"op":"observe_app","imageLimits":{"maxCropBytes":65536,"maxCropPixels":9223372036854775807}}"#,
    #"{"op":"observe_app","imageLimits":{"maxCropBytes":true,"maxCropPixels":65536}}"#,
    #"{"op":"observe_app","imageLimits":{"maxCropBytes":65536.5,"maxCropPixels":65536}}"#,
    #"{"op":"observe_app","imageLimits":{"maxCropBytes":"65536","maxCropPixels":65536}}"#,
    #"{"op":"observe_app","imageLimits":{"maxCropBytes":0,"maxCropPixels":65536}}"#,
    #"{"op":"observe_app","imageLimits":{"maxCropBytes":65536,"maxCropPixels":65536,"fullWindow":true}}"#,
  ]
  for rawJson in overflowCases {
    let dec = CaptureMask.validateObserveAppRequest(
      reqObj: parseJsonObj(rawJson),
      launchMaxCropBytes: 524288,
      launchMaxCropPixels: 1048576,
      effectiveImagePolicy: "masked"
    )
    assertTrue(dec == .textOnly, "malformed/overflowing limit must stay text-only without trapping: \(rawJson)")
  }
  assertTrue(CaptureMask.parseStrictPositiveInt(NSNumber(value: Int64.max), upperBound: Int.max) == nil, "Int64.max must be rejected cleanly")
  assertTrue(CaptureMask.parseStrictPositiveInt(NSNumber(value: Int64(9007199254740993)), upperBound: Int.max) == nil, "2^53+1 imprecise Double must be rejected cleanly")

  assertTrue(
    CaptureMask.validateObserveAppRequest(
      reqObj: parseJsonObj(#"{"op":"observe_app"}"#),
      launchMaxCropBytes: 524288,
      launchMaxCropPixels: 1048576,
      effectiveImagePolicy: "masked"
    ) == .textOnly,
    "absent imageLimits must stay text-only"
  )
  assertTrue(
    CaptureMask.validateObserveAppRequest(
      reqObj: parseJsonObj(#"{"op":"observe_app","imageLimits":{"maxCropBytes":65536,"maxCropPixels":65536}}"#),
      launchMaxCropBytes: 524288,
      launchMaxCropPixels: 1048576,
      effectiveImagePolicy: "text-only"
    ) == .textOnly,
    "text-only policy must block capture"
  )
  assertTrue(
    CaptureMask.validateObserveAppRequest(
      reqObj: parseJsonObj(#"{"op":"observe_app","imageLimits":{"maxCropBytes":65536,"maxCropPixels":65536}}"#),
      launchMaxCropBytes: nil,
      launchMaxCropPixels: 1048576,
      effectiveImagePolicy: "masked"
    ) == .textOnly,
    "missing LaunchConfig cap must stay text-only"
  )

  for forbiddenKey in ["path", "imagePath", "filePath", "windowId", "windowIndex", "target", "cropRect", "reuseView", "attachmentId"] {
    let dForbidden = CaptureMask.validateObserveAppRequest(
      reqObj: parseJsonObj("{\"op\":\"observe_app\",\"\(forbiddenKey)\":\"x\"}"),
      launchMaxCropBytes: 524288,
      launchMaxCropPixels: 1048576,
      effectiveImagePolicy: "text-only"
    )
    if case .rejectForbidden = dForbidden {
      /* expected */
    } else {
      fail("forbidden key '\(forbiddenKey)' was not rejected")
    }
  }
}

/* 2. Sanitization strips _visualAudit and maskRects cleanly while extracting layoutDigest. */
do {
  let raw: [[String: Any]] = [[
    "windowIndex": 0,
    "title": "Form",
    "document": "file:///private/tmp/octopus-fixture/form.draft",
    "bounds": ["x": 100.0, "y": 100.0, "width": 420.0, "height": 240.0],
    "controls": [],
    "maskRects": [["x": 110.0, "y": 120.0, "width": 50.0, "height": 20.0, "reason": "secure_field"]],
    "_visualAudit": [
      "cgWindowId": 42,
      "enumerationComplete": true,
      "unknownChildEncountered": false,
      "missingMaskGeometry": false,
      "hasSheetsOrOverlays": false,
      "layoutDigest": "abc123layout",
      "visualCues": [[
        "identifier": "fixture-static-visual-cue",
        "role": "AXImage",
        "subrole": "",
        "bounds": ["x": 280.0, "y": 150.0, "width": 100.0, "height": 60.0],
      ]],
      "visualMaskRects": [["x": 110.0, "y": 120.0, "width": 50.0, "height": 20.0, "reason": "secure_field"]],
    ],
  ]]
  let (sanitized, cands) = CaptureMask.extractVisualCandidatesAndSanitizeWindows(rawWindows: raw)
  assertTrue(sanitized.count == 1, "expected 1 sanitized window")
  assertTrue(sanitized[0]["_visualAudit"] == nil, "_visualAudit must be stripped")
  assertTrue(sanitized[0]["maskRects"] == nil, "maskRects must be stripped")
  assertTrue(cands.count == 1 && cands[0].cgWindowId == 42 && cands[0].layoutDigest == "abc123layout", "visual candidate + layoutDigest parsed")
}

/* 3. Eligibility & Finding #2 second-incomplete-window completeness checks. */
func makeCandidate(
  winIdx: Int = 0,
  cgWinId: UInt32 = 101,
  winRect: CaptureMask.RectSpec = .init(x: 100, y: 100, width: 420, height: 240),
  enumComplete: Bool = true,
  unknownChild: Bool = false,
  missingMask: Bool = false,
  sheets: Bool = false,
  layoutDigest: String = "digest_v1",
  cues: [CaptureMask.VisualCueCandidate] = [
    .init(identifier: "fixture-static-visual-cue", role: "AXImage", subrole: "", bounds: .init(x: 260, y: 160, width: 120, height: 60))
  ],
  masks: [CaptureMask.MaskRect] = [
    .init(x: 120, y: 140, width: 100, height: 26, reason: "secure_field")
  ]
) -> CaptureMask.WindowVisualCandidate {
  CaptureMask.WindowVisualCandidate(
    windowIndex: winIdx,
    cgWindowId: cgWinId,
    title: "Form",
    document: "file:///private/tmp/octopus-fixture/form.draft",
    windowBounds: winRect,
    enumerationComplete: enumComplete,
    unknownChildEncountered: unknownChild,
    missingMaskGeometry: missingMask,
    hasSheetsOrOverlays: sheets,
    layoutDigest: layoutDigest,
    visualCues: cues,
    maskRects: masks
  )
}

do {
  assertTrue(CaptureMask.selectEligibleVisualCrop(windows: [makeCandidate()]) != nil, "valid single cue must select")
  assertTrue(CaptureMask.selectEligibleVisualCrop(windows: [makeCandidate(cues: [])]) == nil, "0 cues (text sufficient) must return nil")
  assertTrue(CaptureMask.selectEligibleVisualCrop(windows: [makeCandidate(enumComplete: false)]) == nil, "incomplete enumeration must return nil")
  assertTrue(CaptureMask.selectEligibleVisualCrop(windows: [makeCandidate(unknownChild: true)]) == nil, "unknown child must return nil")
  assertTrue(CaptureMask.selectEligibleVisualCrop(windows: [makeCandidate(missingMask: true)]) == nil, "missing mask geometry must return nil")
  assertTrue(CaptureMask.selectEligibleVisualCrop(windows: [makeCandidate(sheets: true)]) == nil, "sheets/overlays must return nil")
  assertTrue(CaptureMask.selectEligibleVisualCrop(windows: [makeCandidate(layoutDigest: "")]) == nil, "missing layoutDigest must return nil")
  assertTrue(CaptureMask.selectEligibleVisualCrop(windows: [makeCandidate(cgWinId: 0)]) == nil, "missing cgWindowId must return nil")

  /* Review counterexample: valid window 0 + incomplete sibling window 1 with 0 cues MUST return nil! */
  let incompleteOther = makeCandidate(winIdx: 1, cgWinId: 102, enumComplete: false, unknownChild: true, cues: [])
  assertTrue(CaptureMask.selectEligibleVisualCrop(windows: [makeCandidate(), incompleteOther]) == nil, "incomplete second in-scope window must reject capture")

  /* Positive control: valid window 0 + complete sibling window 1 with 0 cues selects window 0 cleanly! */
  let completeOther = makeCandidate(winIdx: 1, cgWinId: 102, enumComplete: true, unknownChild: false, cues: [])
  assertTrue(CaptureMask.selectEligibleVisualCrop(windows: [makeCandidate(), completeOther])?.windowIndex == 0, "complete sibling window with 0 cues should still select window 0")

  let dupCues = [
    CaptureMask.VisualCueCandidate(identifier: "fixture-static-visual-cue", role: "AXImage", subrole: "", bounds: .init(x: 260, y: 160, width: 40, height: 40)),
    CaptureMask.VisualCueCandidate(identifier: "fixture-static-visual-cue", role: "AXImage", subrole: "", bounds: .init(x: 320, y: 160, width: 40, height: 40)),
  ]
  assertTrue(CaptureMask.selectEligibleVisualCrop(windows: [makeCandidate(cues: dupCues)]) == nil, "duplicate cues in window must return nil")
  assertTrue(CaptureMask.selectEligibleVisualCrop(windows: [makeCandidate(winIdx: 0), makeCandidate(winIdx: 1, cgWinId: 102)]) == nil, "cues in multiple windows must return nil")

  let wholeWinCue = [CaptureMask.VisualCueCandidate(identifier: "fixture-static-visual-cue", role: "AXImage", subrole: "", bounds: .init(x: 100, y: 100, width: 420, height: 240))]
  assertTrue(CaptureMask.selectEligibleVisualCrop(windows: [makeCandidate(cues: wholeWinCue)]) == nil, "whole-window cue must be rejected")

  let staleMask = [CaptureMask.MaskRect(x: 9999, y: 9999, width: 50, height: 20, reason: "secure_field")]
  assertTrue(CaptureMask.selectEligibleVisualCrop(windows: [makeCandidate(masks: staleMask)]) == nil, "out-of-window stale mask rect must be rejected")
}

/* 4. Finding #1 counterexamples at 1x, 2x, 3x: exact positive vs +1pt X/Y, +/-0.25pt subpixel, +/-1px dimension, changedChild, scale change! */
var driftCounterexamplesPassed = 0
for scale in [1.0, 2.0, 3.0] {
  for kind in ["exact", "shiftX1", "shiftY1", "subpixelPlus", "subpixelMinus", "dimPlus1", "dimMinus1", "changedChild", "scaleDrift", "beyond2pt"] {
    let dx: Double = (kind == "shiftX1") ? 1.0 : (kind == "subpixelPlus" ? 0.25 : (kind == "subpixelMinus" ? -0.25 : (kind == "beyond2pt" ? 2.0 : 0.0)))
    let dy: Double = (kind == "shiftY1") ? 1.0 : (kind == "subpixelPlus" ? 0.25 : 0.0)
    let extraW: Int = (kind == "dimPlus1") ? 1 : (kind == "dimMinus1" ? -1 : 0)
    let movedWin = CGRect(x: 100.0 + dx, y: 100.0 + dy, width: 420.0, height: 240.0)
    let movedCue = CGRect(x: 260.0 + dx, y: 160.0 + dy, width: 120.0, height: 60.0)
    let origRed = CaptureMask.MaskRect(x: 240.0, y: 160.0, width: 20.0, height: 60.0, reason: "secure_field")
    let liveRed = CaptureMask.MaskRect(x: 240.0 + dx + (kind == "changedChild" ? 6.0 : 0.0), y: 160.0 + dy, width: 20.0, height: 60.0, reason: "secure_field")

    let image = makeSyntheticWindowImage(
      winX: Double(movedWin.minX),
      winY: Double(movedWin.minY),
      offX: 0.0,
      offY: 0.0,
      contentW: 420.0,
      contentH: 240.0,
      scale: scale,
      cue: movedCue,
      redRects: [liveRed],
      extraPixelW: extraW
    )

    let deps = CaptureMask.CapturePipelineDependencies(
      isOsSupported: { true },
      checkPermissions: { (true, true) },
      isActiveAndUnrevoked: { $0 == 7 },
      verifyTargetFixtureIdentity: { .init(ok: true, cdHash: "deadbeef01") },
      validateWindowForCapture: { plan, disp, _ in
        if disp == 0 {
          return .init(ok: true, displayId: 77, pointPixelScale: scale, layoutDigest: plan.layoutDigest, windowBounds: plan.windowBounds)
        }
        let postDigest = (kind == "changedChild") ? "digest_child_moved_6pt" : plan.layoutDigest
        let postScale = (kind == "scaleDrift") ? (scale == 1.0 ? 2.0 : 1.0) : scale
        return .init(ok: true, displayId: 77, pointPixelScale: postScale, layoutDigest: postDigest, windowBounds: movedWin)
      },
      captureRawWindow: { _, _, _, stillActive in
        assertTrue(stillActive(), "stillActive must be true")
        return CaptureMask.CapturedWindowFrame(
          image: image,
          scWindowFrame: movedWin,
          contentRect: CGRect(x: 0, y: 0, width: 420, height: 240),
          pointPixelScale: scale
        )
      }
    )

    let out = CaptureMask.captureEligibleMaskedView(
      candidates: [makeCandidate(masks: [origRed])],
      limits: .init(maxCropBytes: 524288, maxCropPixels: 1048576),
      expectedRevocationSeq: 7,
      captureDeadlineNs: assist_monotonic_ns() + 5_000_000_000,
      deps: deps
    )
    if kind == "exact" {
      guard let out = out else { fail("exact aligned case must produce PNG at scale=\(scale)") }
      let audit = auditDecodedPNG(out.pngData)
      assertTrue(audit.width == Int(120.0 * scale) && audit.height == Int(60.0 * scale), "exact PNG size mismatch at scale=\(scale)")
      assertTrue(audit.redPixels == 0 && audit.yellowPixels == 0, "exact PNG exposed sentinel at scale=\(scale)")
      assertTrue(audit.blueTopPixels > 0 && audit.greenBottomPixels > 0, "exact PNG must preserve cue pixels at scale=\(scale)")
    } else {
      assertTrue(out == nil, "counterexample '\(kind)' at scale=\(scale) MUST be discarded (returned non-nil)")
    }
    driftCounterexamplesPassed += 1
  }
}

/* 5. Outward rounding, negative origins, content offsets (title bar/insets), 1x/2x/3x scales, edge overlap, decoded PNG audit. */
var matrixVerified = 0
let scales: [Double] = [1.0, 2.0, 3.0]
let geometries: [(Double, Double, Double, Double)] = [
  (0.0, 0.0, 0.0, 0.0),
  (-1920.5, -1080.25, 4.0, 28.0),
  (-2560.25, 14.75, 0.0, 32.0),
]

for scale in scales {
  for (winX, winY, offX, offY) in geometries {
    let winW = 420.0
    let winH = 260.0
    let contentW = winW - offX
    let contentH = winH - offY
    let cueRect = CGRect(x: winX + offX + 180.3, y: winY + offY + 70.7, width: 120.4, height: 80.6)

    var maskRects: [CaptureMask.MaskRect] = [
      .init(x: Double(cueRect.origin.x) - 10.2, y: Double(cueRect.origin.y) + 8.3, width: 22.7, height: 18.4, reason: "editable_field"),
      .init(x: Double(cueRect.maxX) - 11.6, y: Double(cueRect.origin.y) + 46.2, width: 25.3, height: 18.7, reason: "secure_field"),
      .init(x: Double(cueRect.origin.x) + 32.4, y: Double(cueRect.origin.y) - 6.3, width: 44.5, height: 12.6, reason: "reflected_or_dynamic_text"),
      .init(x: Double(cueRect.origin.x) + 45.1, y: Double(cueRect.maxY) - 9.4, width: 30.8, height: 15.2, reason: "ambiguous_text"),
      .init(x: winX + offX + 12.0, y: winY + offY + 12.0, width: 80.0, height: 24.0, reason: "interactive_control"),
    ]
    if offY >= 20.0 {
      maskRects.append(.init(x: winX + 14.0, y: winY + 6.0, width: 14.0, height: 14.0, reason: "interactive_control"))
    }

    let rawImg = makeSyntheticWindowImage(
      winX: winX, winY: winY, offX: offX, offY: offY,
      contentW: contentW, contentH: contentH, scale: scale,
      cue: cueRect, redRects: maskRects
    )
    let winBounds = CaptureMask.RectSpec(x: winX, y: winY, width: winW, height: winH)
    let cand = makeCandidate(
      winIdx: 0,
      cgWinId: 501,
      winRect: winBounds,
      cues: [.init(identifier: "fixture-static-visual-cue", role: "AXImage", subrole: "", bounds: .init(x: Double(cueRect.origin.x), y: Double(cueRect.origin.y), width: Double(cueRect.size.width), height: Double(cueRect.size.height)))],
      masks: maskRects
    )

    let deps = CaptureMask.CapturePipelineDependencies(
      isOsSupported: { true },
      checkPermissions: { (true, true) },
      isActiveAndUnrevoked: { $0 == 7 },
      verifyTargetFixtureIdentity: { .init(ok: true, cdHash: "deadbeef01") },
      validateWindowForCapture: { plan, expectedDisp, _ in
        let d: UInt32 = expectedDisp == 0 ? 77 : expectedDisp
        return .init(ok: true, displayId: d, pointPixelScale: scale, layoutDigest: plan.layoutDigest, windowBounds: plan.windowBounds)
      },
      captureRawWindow: { plan, _, _, stillActive in
        assertTrue(stillActive(), "stillActive must be true")
        return CaptureMask.CapturedWindowFrame(
          image: rawImg,
          scWindowFrame: plan.windowBounds,
          contentRect: CGRect(x: offX, y: offY, width: contentW, height: contentH),
          pointPixelScale: scale
        )
      }
    )

    guard let out = CaptureMask.captureEligibleMaskedView(
      candidates: [cand],
      limits: .init(maxCropBytes: 524288, maxCropPixels: 1048576),
      expectedRevocationSeq: 7,
      captureDeadlineNs: assist_monotonic_ns() + 5_000_000_000,
      deps: deps
    ) else {
      fail("expected valid masked view at scale=\(scale) origin=(\(winX),\(winY))")
    }

    assertTrue(out.windowIndex == 0 && out.revocationSeq == 7, "windowIndex/revocationSeq mismatch")
    let audit = auditDecodedPNG(out.pngData)
    assertTrue(audit.width == out.width && audit.height == out.height, "decoded PNG dimensions mismatch")
    assertTrue(audit.redPixels == 0, "EXPOSED \(audit.redPixels) RED SENTINEL PIXELS")
    assertTrue(audit.yellowPixels == 0, "EXPOSED \(audit.yellowPixels) OUTSIDE-CUE YELLOW PIXELS")
    assertTrue(audit.blueTopPixels > 0 && audit.greenBottomPixels > 0, "allowlisted static visual cue pixels must be preserved")
    assertTrue(audit.blueBottomPixels == 0 && audit.greenTopPixels == 0, "Y-axis orientation inverted!")
    matrixVerified += 1
  }
}

/* 6. Finding #3 final pre-dispatch handoff revalidation (Pause/Stop/seq/deadline/permission-loss after serialization). */
do {
  let textBytes = Data(#"{"ok":true,"revocationSeq":5,"windows":[]}"#.utf8)
  let maskedBytes = Data(#"{"ok":true,"revocationSeq":5,"windows":[],"maskedView":{"pngBase64":"SECRET"}}"#.utf8)
  let buildRev: (UInt64) -> Data = { seq in Data("{\"ok\":false,\"error\":\"revoked_during_observation\",\"revocationSeq\":\(seq),\"windows\":[]}".utf8) }

  /* Case A: Active + permissions -> delivers masked bytes. */
  var sentA: [Data] = []
  let resA = CaptureMask.dispatchObserveAppReply(
    textOnlyData: textBytes,
    maskedData: maskedBytes,
    expectedRevocationSeq: 5,
    checkFinalAuthority: { .init(grantActive: true, hardStopped: false, permissionsOk: true, currentRevocationSeq: 5) },
    buildRevokedData: buildRev,
    sendData: { sentA.append($0); return true }
  )
  assertTrue(resA == .sentMasked && sentA == [maskedBytes], "active handoff must send masked bytes")

  /* Case B: Pause during serialization -> NEVER sends masked bytes; sends revoked error reply. */
  var sentB: [Data] = []
  let resB = CaptureMask.dispatchObserveAppReply(
    textOnlyData: textBytes,
    maskedData: maskedBytes,
    expectedRevocationSeq: 5,
    checkFinalAuthority: { .init(grantActive: false, hardStopped: false, permissionsOk: true, currentRevocationSeq: 6) },
    buildRevokedData: buildRev,
    sendData: { sentB.append($0); return true }
  )
  assertTrue(resB == .sentRevoked && sentB.count == 1 && !String(data: sentB[0], encoding: .utf8)!.contains("pngBase64"), "pause during serialization must not send masked bytes")

  /* Case C: Stop / deadline during serialization -> drops immediately, sends ZERO bytes. */
  var sentC: [Data] = []
  let resC = CaptureMask.dispatchObserveAppReply(
    textOnlyData: textBytes,
    maskedData: maskedBytes,
    expectedRevocationSeq: 5,
    checkFinalAuthority: { .init(grantActive: false, hardStopped: true, permissionsOk: true, currentRevocationSeq: 6) },
    buildRevokedData: buildRev,
    sendData: { sentC.append($0); return true }
  )
  assertTrue(resC == .droppedStopped && sentC.isEmpty, "stop during serialization must send zero bytes")

  /* Case D: Screen Recording lost between serialization and dispatch (grant active) -> preserves text-only fallback! */
  var sentD: [Data] = []
  let resD = CaptureMask.dispatchObserveAppReply(
    textOnlyData: textBytes,
    maskedData: maskedBytes,
    expectedRevocationSeq: 5,
    checkFinalAuthority: { .init(grantActive: true, hardStopped: false, permissionsOk: false, currentRevocationSeq: 5) },
    buildRevokedData: buildRev,
    sendData: { sentD.append($0); return true }
  )
  assertTrue(resD == .sentTextFallback && sentD == [textBytes], "permission loss at handoff must fall back to text-only reply")

  /* Case E: Mid-raster cancellation aborts applyMasksToImage / processCapturedFrame cleanly. */
  let cueRect = CGRect(x: 260, y: 160, width: 120, height: 60)
  let maskRect = CaptureMask.MaskRect(x: 240, y: 160, width: 30, height: 60, reason: "secure_field")
  let img = makeSyntheticWindowImage(winX: 100, winY: 100, offX: 0, offY: 0, contentW: 420, contentH: 240, scale: 2.0, cue: cueRect, redRects: [maskRect])
  var checks = 0
  let cancelledRaster = CaptureMask.processCapturedFrame(
    frame: .init(image: img, scWindowFrame: CGRect(x: 100, y: 100, width: 420, height: 240), contentRect: CGRect(x: 0, y: 0, width: 420, height: 240), pointPixelScale: 2.0),
    expectedWindowBounds: CGRect(x: 100, y: 100, width: 420, height: 240),
    expectedDisplayId: 10,
    capturedDisplayId: 10,
    expectedPointPixelScale: 2.0,
    cropGlobalRect: cueRect,
    maskRects: [maskRect],
    maxPixels: 1048576,
    maxBytes: 524288,
    shouldContinue: { checks += 1; return checks < 4 }
  )
  assertTrue(cancelledRaster == nil, "mid-raster cancellation must abort and return nil")
}

/* 7. Permissions, macOS 13, revocation stages, CDHash mutation, overlays, caps, and non-zero PID identity checks. */
do {
  let cueRect = CGRect(x: 260, y: 160, width: 120, height: 60)
  let maskRects = [CaptureMask.MaskRect(x: 120, y: 140, width: 100, height: 26, reason: "secure_field")]
  let rawImg = makeSyntheticWindowImage(
    winX: 100, winY: 100, offX: 0, offY: 0, contentW: 420, contentH: 240, scale: 2.0,
    cue: cueRect, redRects: maskRects
  )
  let cand = makeCandidate(
    winIdx: 0,
    cgWinId: 601,
    winRect: .init(x: 100, y: 100, width: 420, height: 240),
    cues: [.init(identifier: "fixture-static-visual-cue", role: "AXImage", subrole: "", bounds: .init(x: 260, y: 160, width: 120, height: 60))],
    masks: maskRects
  )

  func runCase(
    osSupported: Bool = true,
    prePerms: (Bool, Bool) = (true, true),
    postPerms: (Bool, Bool) = (true, true),
    revokeStep: Int = 0,
    preId: CaptureMask.FixtureIdentityVerification = .init(ok: true, cdHash: "aa11"),
    postId: CaptureMask.FixtureIdentityVerification = .init(ok: true, cdHash: "aa11"),
    preDisp: UInt32 = 10,
    postDisp: UInt32 = 10,
    preWinOk: Bool = true,
    postWinOk: Bool = true,
    limits: CaptureMask.ImageLimits = .init(maxCropBytes: 524288, maxCropPixels: 1048576),
    overrideCand: CaptureMask.WindowVisualCandidate? = nil
  ) -> (out: CaptureMask.MaskedViewOutput?, captureCalls: Int) {
    var permCalls = 0, activeCalls = 0, idCalls = 0, valCalls = 0, capCalls = 0
    let deps = CaptureMask.CapturePipelineDependencies(
      isOsSupported: { osSupported },
      checkPermissions: { permCalls += 1; return permCalls == 1 ? prePerms : postPerms },
      isActiveAndUnrevoked: { _ in
        activeCalls += 1
        if revokeStep == 1 && activeCalls == 1 { return false }
        if revokeStep == 2 && activeCalls >= 3 { return false }
        if revokeStep == 3 && activeCalls >= 4 { return false }
        if revokeStep == 4 && activeCalls >= 5 { return false }
        return true
      },
      verifyTargetFixtureIdentity: { idCalls += 1; return idCalls == 1 ? preId : postId },
      validateWindowForCapture: { plan, _, _ in
        valCalls += 1
        if valCalls == 1 {
          return .init(ok: preWinOk, displayId: preDisp, pointPixelScale: 2.0, layoutDigest: plan.layoutDigest, windowBounds: plan.windowBounds)
        }
        return .init(ok: postWinOk, displayId: postDisp, pointPixelScale: 2.0, layoutDigest: plan.layoutDigest, windowBounds: plan.windowBounds)
      },
      captureRawWindow: { plan, _, _, stillActive in
        capCalls += 1
        guard stillActive() else { return nil }
        return CaptureMask.CapturedWindowFrame(
          image: rawImg,
          scWindowFrame: plan.windowBounds,
          contentRect: CGRect(x: 0, y: 0, width: 420, height: 240),
          pointPixelScale: 2.0
        )
      }
    )
    let res = CaptureMask.captureEligibleMaskedView(
      candidates: [overrideCand ?? cand],
      limits: limits,
      expectedRevocationSeq: 3,
      captureDeadlineNs: assist_monotonic_ns() + 5_000_000_000,
      deps: deps
    )
    return (res, capCalls)
  }

  assertTrue(runCase().out != nil, "baseline must succeed")
  let mac13 = runCase(osSupported: false)
  assertTrue(mac13.out == nil && mac13.captureCalls == 0, "macOS 13 must not capture")
  assertTrue(runCase(prePerms: (true, false)).captureCalls == 0, "denied SR must not capture")
  assertTrue(runCase(prePerms: (false, true)).captureCalls == 0, "denied AX must not capture")
  assertTrue(runCase(postPerms: (true, false)).out == nil, "SR revoked during capture must discard")
  assertTrue(runCase(revokeStep: 1).captureCalls == 0, "revoked before capture must not capture")
  assertTrue(runCase(revokeStep: 2).out == nil, "revoked mid-capture must discard")
  assertTrue(runCase(revokeStep: 3).out == nil, "revoked after capture must discard")
  assertTrue(runCase(revokeStep: 4).out == nil, "revoked before return must discard")
  assertTrue(runCase(preId: .init(ok: false, cdHash: "")).captureCalls == 0, "non-fixture must not capture")
  assertTrue(runCase(postId: .init(ok: true, cdHash: "bb22")).out == nil, "CDHash mutation must discard")
  assertTrue(runCase(preDisp: 10, postDisp: 20).out == nil, "display change must discard")
  assertTrue(runCase(preWinOk: false).captureCalls == 0, "pre-capture overlay must not capture")
  assertTrue(runCase(postWinOk: false).out == nil, "post-capture overlay must discard")
  assertTrue(runCase(limits: .init(maxCropBytes: 524288, maxCropPixels: 100)).out == nil, "maxCropPixels cap")
  assertTrue(runCase(limits: .init(maxCropBytes: 16, maxCropPixels: 1048576)).out == nil, "maxCropBytes cap")

  let fullyMaskedCand = makeCandidate(
    winIdx: 0, cgWinId: 601,
    winRect: .init(x: 100, y: 100, width: 420, height: 240),
    cues: [.init(identifier: "fixture-static-visual-cue", role: "AXImage", subrole: "", bounds: .init(x: 260, y: 160, width: 120, height: 60))],
    masks: [.init(x: 258, y: 158, width: 124, height: 64, reason: "secure_field")]
  )
  assertTrue(runCase(overrideCand: fullyMaskedCand).out == nil, "100% masked cue must be discarded")

  /* Self-PID identity checks (zero other-process enumeration, zero AX/TCC): exercise birth/path/signing branches. */
  var selfInfo = AssistProcessInfo()
  assertTrue(assist_get_process_info(getpid(), &selfInfo), "self proc info")
  let selfPath = withUnsafeBytes(of: selfInfo.path) { String(cString: $0.bindMemory(to: CChar.self).baseAddress!) }
  let canonSelf = URL(fileURLWithPath: selfPath).standardizedFileURL.resolvingSymlinksInPath().path

  assertTrue(!CaptureMask.verifyLiveP0FixtureIdentity(
    targetPid: getpid(), expectedStartSec: selfInfo.start_sec + 1, expectedStartUsec: selfInfo.start_usec,
    targetBundleId: CaptureMask.p0FixtureBundleId, targetVersion: CaptureMask.p0FixtureVersion,
    targetSigningTeam: "adhoc", helperSigningMode: ASSIST_SIGNING_INTERNAL_ADHOC, sealedFixtureExePath: canonSelf
  ).ok, "mismatched process birth must fail")

  assertTrue(!CaptureMask.verifyLiveP0FixtureIdentity(
    targetPid: getpid(), expectedStartSec: selfInfo.start_sec, expectedStartUsec: selfInfo.start_usec,
    targetBundleId: CaptureMask.p0FixtureBundleId, targetVersion: CaptureMask.p0FixtureVersion,
    targetSigningTeam: "adhoc", helperSigningMode: ASSIST_SIGNING_INTERNAL_ADHOC, sealedFixtureExePath: "/nonexistent/other"
  ).ok, "mismatched sealed executable path must fail")

  assertTrue(!CaptureMask.verifyLiveP0FixtureIdentity(
    targetPid: getpid(), expectedStartSec: selfInfo.start_sec, expectedStartUsec: selfInfo.start_usec,
    targetBundleId: CaptureMask.p0FixtureBundleId, targetVersion: CaptureMask.p0FixtureVersion,
    targetSigningTeam: "adhoc", helperSigningMode: ASSIST_SIGNING_PUBLIC_DEVELOPER_ID, sealedFixtureExePath: canonSelf
  ).ok, "adhoc fixture in public-developer-id mode must fail")

  assertTrue(!CaptureMask.verifyLiveP0FixtureIdentity(
    targetPid: getpid(), expectedStartSec: selfInfo.start_sec, expectedStartUsec: selfInfo.start_usec,
    targetBundleId: CaptureMask.p0FixtureBundleId, targetVersion: CaptureMask.p0FixtureVersion,
    targetSigningTeam: "adhoc", helperSigningMode: ASSIST_SIGNING_INTERNAL_ADHOC, sealedFixtureExePath: canonSelf
  ).ok, "non-fixture signing identifier on own test binary must fail")

  let stoppedBeforeSck = CaptureMask.captureSingleWindowBoundedSCK(
    windowId: 1,
    expectedWindowBounds: CGRect(x: 0, y: 0, width: 200, height: 100),
    captureDeadlineNs: assist_monotonic_ns() + 1_000_000_000,
    isStillActive: { false }
  )
  assertTrue(stoppedBeforeSck == nil, "captureSingleWindowBoundedSCK must exit immediately when inactive")
}

print("{\"ok\":true,\"matrixVerified\":\(matrixVerified),\"driftCounterexamplesPassed\":\(driftCounterexamplesPassed)}")
`)

    const compile = spawnSync(
      'swiftc',
      [
        '-O',
        '-target', 'arm64-apple-macosx13.0',
        '-import-objc-header', join(coreDir, 'assist_core.h'),
        join(swiftDir, 'MacOSCompat.swift'),
        join(swiftDir, 'CaptureMask.swift'),
        runnerSwift,
        ipcObj,
        axObj,
        '-framework', 'AppKit',
        '-framework', 'ApplicationServices',
        '-framework', 'Security',
        '-framework', 'CoreGraphics',
        '-framework', 'ImageIO',
        '-framework', 'UniformTypeIdentifiers',
        '-Xlinker', '-weak_framework',
        '-Xlinker', 'ScreenCaptureKit',
        '-o', runnerBin,
      ],
      { encoding: 'utf8', timeout: 60_000 },
    )
    expect(compile.status, compile.stderr || compile.stdout).toBe(0)

    const run = spawnSync(runnerBin, [], { encoding: 'utf8', timeout: 30_000 })
    expect(run.status, run.stderr || run.stdout).toBe(0)
    const result = JSON.parse(run.stdout.trim()) as { ok: boolean; matrixVerified: number; driftCounterexamplesPassed: number }
    expect(result.ok).toBe(true)
    expect(result.matrixVerified).toBe(9)
    expect(result.driftCounterexamplesPassed).toBe(30)
  }, 120_000)

  it('compiles LaunchConfig from main.swift and verifies optional maxCropBytes/maxCropPixels decoding and fail-closed defaults', async () => {
    const mainSrc = await readFile(join(NATIVE_ASSIST_DIR, 'swift/main.swift'), 'utf8')
    const cfgStart = mainSrc.indexOf('struct AllowlistRuleConfig:')
    const cfgEnd = mainSrc.indexOf('private func compareDottedVersions(')
    expect(cfgStart).toBeGreaterThan(-1)
    expect(cfgEnd).toBeGreaterThan(cfgStart)
    const testAttrStart = mainSrc.indexOf('struct TestAttribution:')
    const testAttrEnd = mainSrc.indexOf('}', testAttrStart)
    expect(testAttrStart).toBeGreaterThan(-1)
    expect(testAttrEnd).toBeGreaterThan(testAttrStart)

    const cfgSlice = mainSrc.slice(cfgStart, cfgEnd)
    const attrSlice = mainSrc.slice(testAttrStart, testAttrEnd + 1)

    const cfgSwift = join(workDir, 'launch_cfg_probe.swift')
    const cfgBin = join(workDir, 'launch_cfg_probe')
    await writeFile(cfgSwift, `
import Foundation

${cfgSlice}
${attrSlice}

let base: [String: Any] = [
  "signingMode": "internal-adhoc",
  "nodePath": "/usr/local/bin/node",
  "workerEntry": "/tmp/worker.js",
  "manifestPath": "/tmp/manifest.json",
  "localesDir": "/tmp/locales",
  "locale": "zh",
  "canonicalLockPath": "/tmp/lock",
  "leaseFd": 3,
  "handshakeTimeoutMs": 2000,
  "heartbeatMs": 750,
  "heartbeatMissLimit": 3,
  "shutdownGraceMs": 1500,
  "axMessagingTimeoutMs": 1000,
  "readbackTimeoutMs": 2000,
  "inputQuietMs": 500,
  "maxObservationNodes": 400,
  "targetPid": 0,
  "mode": "guide",
  "taskText": "test",
  "appName": "OctopusTwoWindowFixture",
  "imagePolicy": "masked",
  "providerId": "deepseek-official",
  "modelId": "deepseek-flash",
  "endpointUrl": "https://api.deepseek.com/anthropic/v1/messages",
  "adapterId": "llm-deepseek",
  "credentialRef": "DEEPSEEK_API_KEY",
  "routeDigest": "deadbeef",
  "isLoopbackHttp": false,
]

let d1 = try JSONSerialization.data(withJSONObject: base)
let c1 = try JSONDecoder().decode(LaunchConfig.self, from: d1)
guard c1.maxCropBytes == nil && c1.maxCropPixels == nil else { exit(2) }

var withCaps = base
withCaps["maxCropBytes"] = 524288
withCaps["maxCropPixels"] = 1048576
let d2 = try JSONSerialization.data(withJSONObject: withCaps)
let c2 = try JSONDecoder().decode(LaunchConfig.self, from: d2)
guard c2.maxCropBytes == 524288 && c2.maxCropPixels == 1048576 else { exit(3) }

var badType = base
badType["maxCropBytes"] = "524288"
let d3 = try JSONSerialization.data(withJSONObject: badType)
let badDecoded = (try? JSONDecoder().decode(LaunchConfig.self, from: d3)) != nil
guard !badDecoded else { exit(4) }

print("{\\"ok\\":true}")
`)

    const comp = spawnSync('swiftc', ['-O', '-target', 'arm64-apple-macosx13.0', cfgSwift, '-o', cfgBin], {
      encoding: 'utf8',
      timeout: 30_000,
    })
    expect(comp.status, comp.stderr).toBe(0)
    const run = spawnSync(cfgBin, [], { encoding: 'utf8', timeout: 10_000 })
    expect(run.status, run.stderr).toBe(0)
    expect(JSON.parse(run.stdout.trim())).toEqual({ ok: true })
  }, 60_000)

  it('compiles real assist_ax.m collector & layout re-audit against isolated AX dictionaries and proves zero value requests on secure/uncertain/AXImage/text-only paths', async () => {
    const axSrc = await readFile(join(NATIVE_ASSIST_DIR, 'core/assist_ax.m'), 'utf8')

    const strStart = axSrc.indexOf('static NSString *ax_copy_string_strict(')
    const strEnd = axSrc.indexOf('static bool ax_copy_frame_strict(')
    const predStart = axSrc.indexOf('static bool is_secure_control(')
    const predEnd = axSrc.indexOf('static bool ax_window_has_sheets(')
    const ruleStart = axSrc.indexOf('static bool control_matches_allowlist_rules(')
    const ruleEnd = axSrc.indexOf('char *assist_collect_app_controls_scoped_visual_json(')
    const auditStart = axSrc.indexOf('static void audit_window_visual_layout_only(')
    const auditEnd = axSrc.indexOf('bool assist_validate_window_for_capture(')

    expect(strStart).toBeGreaterThan(-1)
    expect(strEnd).toBeGreaterThan(strStart)
    expect(predStart).toBeGreaterThan(-1)
    expect(predEnd).toBeGreaterThan(predStart)
    expect(ruleStart).toBeGreaterThan(-1)
    expect(ruleEnd).toBeGreaterThan(ruleStart)
    expect(auditStart).toBeGreaterThan(-1)
    expect(auditEnd).toBeGreaterThan(auditStart)

    const slice = [
      axSrc.slice(strStart, strEnd),
      axSrc.slice(predStart, predEnd),
      axSrc.slice(ruleStart, ruleEnd),
      axSrc.slice(auditStart, auditEnd),
    ].join('\n').replaceAll('AXUIElementCopyAttributeValue', 'fakeAxCopy')

    /* External guard: prove the inert probe has zero live AX, CGWindow, or process/signal APIs. */
    expect(slice).not.toMatch(/AXUIElementCopy|AXIsProcess|CGWindow|kill\(|signal\(/)

    const probeM = join(workDir, 'inert_ax_dict_probe.m')
    const probeBin = join(workDir, 'inert_ax_dict_probe')
    await writeFile(
      probeM,
      `#import <CommonCrypto/CommonDigest.h>
#import <Foundation/Foundation.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdio.h>
#include <string.h>

typedef CFTypeRef AXUIElementRef;
typedef int AXError;
enum { kAXErrorSuccess = 0, kAXErrorAttributeUnsupported = 1, kAXErrorNoValue = 2, kAXErrorIllegalArgument = 3, kAXErrorCannotComplete = 4 };
#define kAXRoleAttribute CFSTR("role")
#define kAXSubroleAttribute CFSTR("sub")
#define kAXIdentifierAttribute CFSTR("id")
#define kAXChildrenAttribute CFSTR("kids")
#define kAXValueAttribute CFSTR("value")
#define kAXDescriptionAttribute CFSTR("description")
#define kAXTitleAttribute CFSTR("title")
#define kAXTitleUIElementAttribute CFSTR("label")
#define kAXEnabledAttribute CFSTR("enabled")
#define kAXFocusedAttribute CFSTR("focused")
#define AXUIElementGetTypeID CFDictionaryGetTypeID

static _Atomic bool g_stop_flag = false;
static _Atomic bool g_paused_flag = false;
static _Atomic bool g_ownership_lost_flag = false;
static int g_value_requests = 0;

static uint64_t assist_monotonic_ns(void) { return 1000ULL; }
static bool capture_deadline_or_revoked(uint64_t seq, uint64_t dl) { (void)seq; (void)dl; return false; }

static AXError fakeAxCopy(CFTypeRef e, CFStringRef a, CFTypeRef *res) {
  NSDictionary *obj = (__bridge NSDictionary *)e;
  NSString *key = (__bridge NSString *)a;
  if ([key isEqualToString:@"value"]) g_value_requests++;
  if ([obj[@"fail"] isEqual:key]) return kAXErrorCannotComplete;
  id value = obj[key];
  if (value == nil) return kAXErrorAttributeUnsupported;
  *res = CFRetain((__bridge CFTypeRef)value);
  return kAXErrorSuccess;
}

static bool ax_copy_frame_strict(CFTypeRef e, CGRect *r) {
  NSDictionary *obj = (__bridge NSDictionary *)e;
  NSDictionary *fr = obj[@"frame"];
  if (fr != nil) {
    *r = CGRectMake([fr[@"x"] doubleValue], [fr[@"y"] doubleValue], [fr[@"w"] doubleValue], [fr[@"h"] doubleValue]);
    return r->size.width > 0 && r->size.height > 0;
  }
  *r = CGRectMake(260, 160, 120, 60);
  return true;
}

static bool control_supports_conditional_write(CFTypeRef e, NSString **rev) {
  if (rev != NULL) *rev = @"1:0";
  return [(__bridge NSDictionary *)e objectForKey:@"cas"] != nil;
}

#define sha256_hex_nsstring(...) ((void)0)
#define register_observed_control(...) ((void)0)

${slice}

static NSDictionary *runTrial(NSDictionary *el, bool collectVisual) {
  g_value_requests = 0;
  AssistWindowVisualAudit au;
  memset(&au, 0, sizeof(au));
  au.enumeration_complete = true;
  uint64_t secReads = 0;
  NSMutableArray *controls = [NSMutableArray array];
  NSMutableArray *masks = [NSMutableArray array];
  NSMutableArray *cues = [NSMutableArray array];
  NSMutableArray *visMasks = [NSMutableArray array];
  const char *roles[] = { "AXTextField" };
  const char *ids[] = { "fixture-field" };
  collect_controls_recursive(
    (__bridge CFTypeRef)el, NULL, 0, 0, 0, 0, @"", @"", 0, 400,
    true, collectVisual, 0, roles, ids, 1,
    controls, masks, cues, visMasks, &au, &secReads
  );
  return @{
    @"complete": @(au.enumeration_complete),
    @"valueRequests": @(g_value_requests),
    @"reported": @(secReads),
    @"controls": @(controls.count),
    @"cues": @(cues.count),
  };
}

int main(void) {
  @autoreleasepool {
    NSDictionary *tSecure = runTrial(@{@"role":@"AXTextField",@"id":@"fixture-field",@"sub":@"AXSecureTextField",@"cas":@YES}, true);
    NSDictionary *tSecureSubFailed = runTrial(@{@"role":@"AXTextField",@"id":@"fixture-field",@"sub":@"AXSecureTextField",@"fail":@"sub",@"cas":@YES}, true);
    NSDictionary *tSecureIdFailed = runTrial(@{@"role":@"AXTextField",@"id":@"fixture-field",@"fail":@"id",@"cas":@YES}, true);
    NSDictionary *tOrdinary = runTrial(@{@"role":@"AXTextField",@"id":@"fixture-field",@"value":@"hello",@"cas":@YES}, true);
    NSDictionary *tCueVisual = runTrial(@{@"role":@"AXImage",@"id":@"fixture-static-visual-cue"}, true);
    NSDictionary *tCueTextOnly = runTrial(@{@"role":@"AXImage",@"id":@"fixture-static-visual-cue"}, false);
    NSDictionary *tCueSubFailed = runTrial(@{@"role":@"AXImage",@"id":@"fixture-static-visual-cue",@"sub":@"AXSecureTextField",@"fail":@"sub"}, true);
    NSDictionary *tOtherImg = runTrial(@{@"role":@"AXImage",@"id":@"other"}, true);

    /* Prove zero-value-read layout re-audit detects a 6pt child move via distinct layoutDigest! */
    NSDictionary *winA = @{
      @"role": @"AXWindow",
      @"kids": @[
        @{@"role": @"AXImage", @"id": @"fixture-static-visual-cue", @"frame": @{@"x": @260, @"y": @160, @"w": @120, @"h": @60}},
        @{@"role": @"AXSecureTextField", @"id": @"fixture-password-field", @"frame": @{@"x": @240, @"y": @160, @"w": @20, @"h": @60}},
      ],
    };
    NSDictionary *winB = @{
      @"role": @"AXWindow",
      @"kids": @[
        @{@"role": @"AXImage", @"id": @"fixture-static-visual-cue", @"frame": @{@"x": @260, @"y": @160, @"w": @120, @"h": @60}},
        @{@"role": @"AXSecureTextField", @"id": @"fixture-password-field", @"frame": @{@"x": @246, @"y": @160, @"w": @20, @"h": @60}},
      ],
    };

    g_value_requests = 0;
    AssistWindowVisualAudit auA = {.enumeration_complete = true};
    NSMutableArray *cuesA = [NSMutableArray array], *masksA = [NSMutableArray array];
    audit_window_visual_layout_only((__bridge CFTypeRef)winA, 0, 400, 1, 0, cuesA, masksA, &auA);
    char digA[65] = {0};
    compute_window_layout_digest(101, @"Form", @"file:///tmp/form.draft", CGRectMake(100,100,420,240), &auA, cuesA, masksA, digA, sizeof(digA));

    AssistWindowVisualAudit auB = {.enumeration_complete = true};
    NSMutableArray *cuesB = [NSMutableArray array], *masksB = [NSMutableArray array];
    audit_window_visual_layout_only((__bridge CFTypeRef)winB, 0, 400, 1, 0, cuesB, masksB, &auB);
    char digB[65] = {0};
    compute_window_layout_digest(101, @"Form", @"file:///tmp/form.draft", CGRectMake(100,100,420,240), &auB, cuesB, masksB, digB, sizeof(digB));

    NSDictionary *out = @{
      @"secure": tSecure,
      @"secureSubFailed": tSecureSubFailed,
      @"secureIdFailed": tSecureIdFailed,
      @"ordinary": tOrdinary,
      @"cueVisual": tCueVisual,
      @"cueTextOnly": tCueTextOnly,
      @"cueSubFailed": tCueSubFailed,
      @"otherImg": tOtherImg,
      @"reauditValueRequests": @(g_value_requests),
      @"layoutDigestChanged": @((bool)(strcmp(digA, digB) != 0 && digA[0] != '\\0' && digB[0] != '\\0')),
    };
    NSData *json = [NSJSONSerialization dataWithJSONObject:out options:NSJSONWritingSortedKeys error:nil];
    fwrite(json.bytes, 1, json.length, stdout);
    fputc('\\n', stdout);
  }
  return 0;
}
`,
    )
    const comp = spawnSync('clang', ['-Wall', '-Wextra', '-fobjc-arc', '-framework', 'Foundation', '-framework', 'CoreGraphics', probeM, '-o', probeBin], {
      encoding: 'utf8',
      timeout: 30_000,
    })
    expect(comp.status, comp.stderr).toBe(0)
    const run = spawnSync(probeBin, [], { encoding: 'utf8', timeout: 10_000 })
    expect(run.status, run.stderr).toBe(0)
    expect(JSON.parse(run.stdout.trim())).toEqual({
      secure: { complete: true, valueRequests: 0, reported: 0, controls: 0, cues: 0 },
      secureSubFailed: { complete: false, valueRequests: 0, reported: 0, controls: 0, cues: 0 },
      secureIdFailed: { complete: false, valueRequests: 0, reported: 0, controls: 0, cues: 0 },
      ordinary: { complete: true, valueRequests: 1, reported: 0, controls: 1, cues: 0 },
      cueVisual: { complete: true, valueRequests: 0, reported: 0, controls: 0, cues: 1 },
      cueTextOnly: { complete: true, valueRequests: 0, reported: 0, controls: 0, cues: 0 },
      cueSubFailed: { complete: false, valueRequests: 0, reported: 0, controls: 0, cues: 0 },
      otherImg: { complete: false, valueRequests: 0, reported: 0, controls: 0, cues: 0 },
      reauditValueRequests: 0,
      layoutDigestChanged: true,
    })
  }, 60_000)
})
