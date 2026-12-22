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

  it('compiles real CaptureMask.swift and verifies wire JSON rules, eligibility, outward masking, negative origins, geometry/display drift, PNG decode, and revocation with synthetic pixels', async () => {
    const coreDir = join(NATIVE_ASSIST_DIR, 'core')
    const swiftDir = join(NATIVE_ASSIST_DIR, 'swift')
    const ipcObj = join(workDir, 'assist_ipc_mask.o')
    const axObj = join(workDir, 'assist_ax_mask.o')
    const runnerSwift = join(workDir, 'main.swift')
    const runnerBin = join(workDir, 'mask_runner')

    const cIpc = spawnSync('clang', ['-O3', '-Wall', '-Wextra', '-arch', 'arm64', '-c', join(coreDir, 'assist_ipc.c'), '-o', ipcObj], {
      encoding: 'utf8',
    })
    expect(cIpc.status, cIpc.stderr).toBe(0)
    const cAx = spawnSync('clang', ['-O3', '-Wall', '-Wextra', '-fobjc-arc', '-arch', 'arm64', '-c', join(coreDir, 'assist_ax.m'), '-o', axObj], {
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
  redRects: [CaptureMask.MaskRect]
) -> CGImage {
  let outW = Int(round(contentW * scale))
  let outH = Int(round(contentH * scale))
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

/* 1. Wire JSON request validation: narrowing, widening refusal, invalid types, text-only, forbidden keys. */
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

  let dAbsent = CaptureMask.validateObserveAppRequest(
    reqObj: parseJsonObj(#"{"op":"observe_app"}"#),
    launchMaxCropBytes: 524288,
    launchMaxCropPixels: 1048576,
    effectiveImagePolicy: "masked"
  )
  assertTrue(dAbsent == .textOnly, "absent imageLimits must stay text-only")

  let dTextOnly = CaptureMask.validateObserveAppRequest(
    reqObj: parseJsonObj(#"{"op":"observe_app","imageLimits":{"maxCropBytes":65536,"maxCropPixels":65536}}"#),
    launchMaxCropBytes: 524288,
    launchMaxCropPixels: 1048576,
    effectiveImagePolicy: "text-only"
  )
  assertTrue(dTextOnly == .textOnly, "text-only policy must block capture")

  let dMissingLaunch = CaptureMask.validateObserveAppRequest(
    reqObj: parseJsonObj(#"{"op":"observe_app","imageLimits":{"maxCropBytes":65536,"maxCropPixels":65536}}"#),
    launchMaxCropBytes: nil,
    launchMaxCropPixels: 1048576,
    effectiveImagePolicy: "masked"
  )
  assertTrue(dMissingLaunch == .textOnly, "missing LaunchConfig cap must stay text-only")

  let dZeroLaunch = CaptureMask.validateObserveAppRequest(
    reqObj: parseJsonObj(#"{"op":"observe_app","imageLimits":{"maxCropBytes":65536,"maxCropPixels":65536}}"#),
    launchMaxCropBytes: 0,
    launchMaxCropPixels: 1048576,
    effectiveImagePolicy: "masked"
  )
  assertTrue(dZeroLaunch == .textOnly, "zero LaunchConfig cap must stay text-only")

  let dNegLaunch = CaptureMask.validateObserveAppRequest(
    reqObj: parseJsonObj(#"{"op":"observe_app","imageLimits":{"maxCropBytes":65536,"maxCropPixels":65536}}"#),
    launchMaxCropBytes: -10,
    launchMaxCropPixels: 1048576,
    effectiveImagePolicy: "masked"
  )
  assertTrue(dNegLaunch == .textOnly, "negative LaunchConfig cap must stay text-only")

  let dBoolVal = CaptureMask.validateObserveAppRequest(
    reqObj: parseJsonObj(#"{"op":"observe_app","imageLimits":{"maxCropBytes":true,"maxCropPixels":65536}}"#),
    launchMaxCropBytes: 524288,
    launchMaxCropPixels: 1048576,
    effectiveImagePolicy: "masked"
  )
  assertTrue(dBoolVal == .textOnly, "boolean JSON imageLimits value must fall back to text-only")

  let dFloatVal = CaptureMask.validateObserveAppRequest(
    reqObj: parseJsonObj(#"{"op":"observe_app","imageLimits":{"maxCropBytes":65536.5,"maxCropPixels":65536}}"#),
    launchMaxCropBytes: 524288,
    launchMaxCropPixels: 1048576,
    effectiveImagePolicy: "masked"
  )
  assertTrue(dFloatVal == .textOnly, "fractional JSON imageLimits value must fall back to text-only")

  let dStrVal = CaptureMask.validateObserveAppRequest(
    reqObj: parseJsonObj(#"{"op":"observe_app","imageLimits":{"maxCropBytes":"65536","maxCropPixels":65536}}"#),
    launchMaxCropBytes: 524288,
    launchMaxCropPixels: 1048576,
    effectiveImagePolicy: "masked"
  )
  assertTrue(dStrVal == .textOnly, "string JSON imageLimits value must fall back to text-only")

  let dExtraLimitKey = CaptureMask.validateObserveAppRequest(
    reqObj: parseJsonObj(#"{"op":"observe_app","imageLimits":{"maxCropBytes":65536,"maxCropPixels":65536,"fullWindow":true}}"#),
    launchMaxCropBytes: 524288,
    launchMaxCropPixels: 1048576,
    effectiveImagePolicy: "masked"
  )
  assertTrue(dExtraLimitKey == .textOnly, "extra key in imageLimits must fall back to text-only")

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

/* 2. Sanitization strips _visualAudit and maskRects cleanly. */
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
  assertTrue(cands.count == 1 && cands[0].cgWindowId == 42 && cands[0].visualCues.count == 1, "visual candidate parsed")
}

/* 3. Eligibility negative controls: text-sufficient, unknown child, incomplete enum, missing mask geometry, sheets, duplicate cues, whole-window cue. */
func makeCandidate(
  winIdx: Int = 0,
  cgWinId: UInt32 = 101,
  winRect: CaptureMask.RectSpec = .init(x: 100, y: 100, width: 420, height: 240),
  enumComplete: Bool = true,
  unknownChild: Bool = false,
  missingMask: Bool = false,
  sheets: Bool = false,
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
  assertTrue(CaptureMask.selectEligibleVisualCrop(windows: [makeCandidate(cgWinId: 0)]) == nil, "missing cgWindowId must return nil")

  let dupCues = [
    CaptureMask.VisualCueCandidate(identifier: "fixture-static-visual-cue", role: "AXImage", subrole: "", bounds: .init(x: 260, y: 160, width: 40, height: 40)),
    CaptureMask.VisualCueCandidate(identifier: "fixture-static-visual-cue", role: "AXImage", subrole: "", bounds: .init(x: 320, y: 160, width: 40, height: 40)),
  ]
  assertTrue(CaptureMask.selectEligibleVisualCrop(windows: [makeCandidate(cues: dupCues)]) == nil, "duplicate cues in window must return nil")
  assertTrue(CaptureMask.selectEligibleVisualCrop(windows: [makeCandidate(winIdx: 0), makeCandidate(winIdx: 1, cgWinId: 102)]) == nil, "cues in multiple windows must return nil")

  let wholeWinCue = [CaptureMask.VisualCueCandidate(identifier: "fixture-static-visual-cue", role: "AXImage", subrole: "", bounds: .init(x: 100, y: 100, width: 420, height: 240))]
  assertTrue(CaptureMask.selectEligibleVisualCrop(windows: [makeCandidate(cues: wholeWinCue)]) == nil, "whole-window cue must be rejected (no generic whole-window fallback)")

  let wrongIdCue = [CaptureMask.VisualCueCandidate(identifier: "other-img", role: "AXImage", subrole: "", bounds: .init(x: 260, y: 160, width: 80, height: 40))]
  assertTrue(CaptureMask.selectEligibleVisualCrop(windows: [makeCandidate(cues: wrongIdCue)]) == nil, "non-allowlisted cue identifier must be rejected")

  let staleMask = [CaptureMask.MaskRect(x: 9999, y: 9999, width: 50, height: 20, reason: "secure_field")]
  assertTrue(CaptureMask.selectEligibleVisualCrop(windows: [makeCandidate(masks: staleMask)]) == nil, "out-of-window stale mask rect must be rejected")
}

/* 4. Outward rounding, negative origins, content offsets (title bar/insets), 1x/2x/3x scales, edge overlap, decoded PNG audit. */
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

    /* Protected red rects: overlapping cue left/right/top/bottom edges at fractional coordinates + disjoint + title-bar chrome button! */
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
      validateWindowForCapture: { plan, expectedDisp in
        let d: UInt32 = expectedDisp == 0 ? 77 : expectedDisp
        return .init(ok: true, displayId: d, windowBounds: plan.windowBounds)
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
    assertTrue(out.pngData.count <= 524288 && out.width * out.height <= 1048576, "limits exceeded")
    let audit = auditDecodedPNG(out.pngData)
    assertTrue(audit.width == out.width && audit.height == out.height, "decoded PNG dimensions mismatch")
    assertTrue(audit.redPixels == 0, "EXPOSED \(audit.redPixels) RED SENTINEL PIXELS at scale=\(scale) origin=(\(winX),\(winY))")
    assertTrue(audit.yellowPixels == 0, "EXPOSED \(audit.yellowPixels) OUTSIDE-CUE YELLOW PIXELS at scale=\(scale)")
    assertTrue(audit.blueTopPixels > 0 && audit.greenBottomPixels > 0, "allowlisted static visual cue pixels must be preserved")
    assertTrue(audit.blueBottomPixels == 0 && audit.greenTopPixels == 0, "Y-axis orientation inverted!")
    matrixVerified += 1
  }
}

/* 5. Geometry drift, display change, scale mismatch, overlay, caps, permissions, macOS 13, revocation, CDHash mutation. */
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
    frameShiftX: Double = 0,
    frameScale: Double = 2.0,
    limits: CaptureMask.ImageLimits = .init(maxCropBytes: 524288, maxCropPixels: 1048576),
    overrideCand: CaptureMask.WindowVisualCandidate? = nil
  ) -> (out: CaptureMask.MaskedViewOutput?, captureCalls: Int) {
    var permCalls = 0
    var activeCalls = 0
    var idCalls = 0
    var valCalls = 0
    var capCalls = 0
    let deps = CaptureMask.CapturePipelineDependencies(
      isOsSupported: { osSupported },
      checkPermissions: {
        permCalls += 1
        return permCalls == 1 ? prePerms : postPerms
      },
      isActiveAndUnrevoked: { _ in
        activeCalls += 1
        if revokeStep == 1 && activeCalls == 1 { return false }
        if revokeStep == 2 && activeCalls >= 3 { return false }
        if revokeStep == 3 && activeCalls >= 4 { return false }
        if revokeStep == 4 && activeCalls >= 5 { return false }
        return true
      },
      verifyTargetFixtureIdentity: {
        idCalls += 1
        return idCalls == 1 ? preId : postId
      },
      validateWindowForCapture: { plan, _ in
        valCalls += 1
        if valCalls == 1 {
          return .init(ok: preWinOk, displayId: preDisp, windowBounds: plan.windowBounds)
        }
        return .init(ok: postWinOk, displayId: postDisp, windowBounds: plan.windowBounds)
      },
      captureRawWindow: { plan, _, _, stillActive in
        capCalls += 1
        guard stillActive() else { return nil }
        let shifted = CGRect(
          x: plan.windowBounds.origin.x + frameShiftX,
          y: plan.windowBounds.origin.y,
          width: plan.windowBounds.size.width,
          height: plan.windowBounds.size.height
        )
        return CaptureMask.CapturedWindowFrame(
          image: rawImg,
          scWindowFrame: shifted,
          contentRect: CGRect(x: 0, y: 0, width: 420, height: 240),
          pointPixelScale: frameScale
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

  let pos = runCase()
  assertTrue(pos.out != nil && pos.captureCalls == 1, "baseline must succeed")

  let mac13 = runCase(osSupported: false)
  assertTrue(mac13.out == nil && mac13.captureCalls == 0, "macOS 13 must not capture")

  let noSr = runCase(prePerms: (true, false))
  assertTrue(noSr.out == nil && noSr.captureCalls == 0, "denied SR must not capture")
  let noAx = runCase(prePerms: (false, true))
  assertTrue(noAx.out == nil && noAx.captureCalls == 0, "denied AX must not capture")
  let lostSr = runCase(postPerms: (true, false))
  assertTrue(lostSr.out == nil && lostSr.captureCalls == 1, "SR revoked during capture must discard")

  let revBefore = runCase(revokeStep: 1)
  assertTrue(revBefore.out == nil && revBefore.captureCalls == 0, "revoked before capture must not capture")
  let revDuring = runCase(revokeStep: 2)
  assertTrue(revDuring.out == nil, "revoked during capture must discard")
  let revPost = runCase(revokeStep: 3)
  assertTrue(revPost.out == nil, "revoked after capture must discard")
  let revFinal = runCase(revokeStep: 4)
  assertTrue(revFinal.out == nil, "revoked before return must discard")

  let badId = runCase(preId: .init(ok: false, cdHash: ""))
  assertTrue(badId.out == nil && badId.captureCalls == 0, "non-fixture identity must not capture")
  let mutatedCdHash = runCase(postId: .init(ok: true, cdHash: "bb22"))
  assertTrue(mutatedCdHash.out == nil, "CDHash change mid-capture must discard")

  let drift = runCase(frameShiftX: 3.0)
  assertTrue(drift.out == nil, "window geometry drift > 1.5pt must discard")
  let dispChange = runCase(preDisp: 10, postDisp: 20)
  assertTrue(dispChange.out == nil, "display change must discard")
  let scaleMismatch = runCase(frameScale: 1.0)
  assertTrue(scaleMismatch.out == nil, "display scale mismatch must discard")
  let preOverlay = runCase(preWinOk: false)
  assertTrue(preOverlay.out == nil && preOverlay.captureCalls == 0, "pre-capture overlay must not capture")
  let postOverlay = runCase(postWinOk: false)
  assertTrue(postOverlay.out == nil, "post-capture overlay must discard")

  let tinyPixels = runCase(limits: .init(maxCropBytes: 524288, maxCropPixels: 100))
  assertTrue(tinyPixels.out == nil, "exceeding maxCropPixels must discard")
  let tinyBytes = runCase(limits: .init(maxCropBytes: 16, maxCropPixels: 1048576))
  assertTrue(tinyBytes.out == nil, "exceeding maxCropBytes must discard")

  let fullyMaskedCand = makeCandidate(
    winIdx: 0,
    cgWinId: 601,
    winRect: .init(x: 100, y: 100, width: 420, height: 240),
    cues: [.init(identifier: "fixture-static-visual-cue", role: "AXImage", subrole: "", bounds: .init(x: 260, y: 160, width: 120, height: 60))],
    masks: [.init(x: 258, y: 158, width: 124, height: 64, reason: "secure_field")]
  )
  let fullyMasked = runCase(overrideCand: fullyMaskedCand)
  assertTrue(fullyMasked.out == nil, "100% masked visual cue must be discarded")

  /* Fixture identity negative controls (pure pre-checks, zero live AX/TCC/other-process calls). */
  let nonFixture = CaptureMask.verifyLiveP0FixtureIdentity(
    targetPid: 0,
    expectedStartSec: 1,
    expectedStartUsec: 0,
    targetBundleId: "com.apple.TextEdit",
    targetVersion: "1.0",
    targetSigningTeam: "adhoc",
    helperSigningMode: ASSIST_SIGNING_INTERNAL_ADHOC,
    sealedFixtureExePath: "/nonexistent/fixture"
  )
  assertTrue(!nonFixture.ok, "real user app bundleId must fail P0 fixture check")

  let wrongVer = CaptureMask.verifyLiveP0FixtureIdentity(
    targetPid: 0,
    expectedStartSec: 1,
    expectedStartUsec: 0,
    targetBundleId: CaptureMask.p0FixtureBundleId,
    targetVersion: "2.0",
    targetSigningTeam: "adhoc",
    helperSigningMode: ASSIST_SIGNING_INTERNAL_ADHOC,
    sealedFixtureExePath: "/nonexistent/fixture"
  )
  assertTrue(!wrongVer.ok, "wrong fixture version must fail")

  let noSealedExe = CaptureMask.verifyLiveP0FixtureIdentity(
    targetPid: 0,
    expectedStartSec: 1,
    expectedStartUsec: 0,
    targetBundleId: CaptureMask.p0FixtureBundleId,
    targetVersion: CaptureMask.p0FixtureVersion,
    targetSigningTeam: "adhoc",
    helperSigningMode: ASSIST_SIGNING_INTERNAL_ADHOC,
    sealedFixtureExePath: nil
  )
  assertTrue(!noSealedExe.ok, "absent sealed fixture exe must fail")

  let emptyTeam = CaptureMask.verifyLiveP0FixtureIdentity(
    targetPid: 0,
    expectedStartSec: 1,
    expectedStartUsec: 0,
    targetBundleId: CaptureMask.p0FixtureBundleId,
    targetVersion: CaptureMask.p0FixtureVersion,
    targetSigningTeam: "",
    helperSigningMode: ASSIST_SIGNING_INTERNAL_ADHOC,
    sealedFixtureExePath: "/nonexistent/fixture"
  )
  assertTrue(!emptyTeam.ok, "empty fixture signing team must fail")

  /* Stop before SCK exits immediately without invoking ScreenCaptureKit. */
  let stoppedBeforeSck = CaptureMask.captureSingleWindowBoundedSCK(
    windowId: 1,
    expectedWindowBounds: CGRect(x: 0, y: 0, width: 200, height: 100),
    captureDeadlineNs: assist_monotonic_ns() + 1_000_000_000,
    isStillActive: { false }
  )
  assertTrue(stoppedBeforeSck == nil, "captureSingleWindowBoundedSCK must exit immediately when inactive")

  /* Edge-clipping: mask rect extending across window boundary clips cleanly with zero exposed red pixels. */
  let edgeCue = CGRect(x: 340.0, y: 200.0, width: 179.6, height: 139.6)
  let edgeMask = CaptureMask.MaskRect(x: 500.2, y: 320.3, width: 30.0, height: 30.0, reason: "editable_field")
  let edgeImg = makeSyntheticWindowImage(
    winX: 100, winY: 100, offX: 0, offY: 0, contentW: 420, contentH: 240, scale: 2.0,
    cue: edgeCue, redRects: [edgeMask]
  )
  let edgeProcessed = CaptureMask.processCapturedFrame(
    frame: CaptureMask.CapturedWindowFrame(
      image: edgeImg,
      scWindowFrame: CGRect(x: 100, y: 100, width: 420, height: 240),
      contentRect: CGRect(x: 0, y: 0, width: 420, height: 240),
      pointPixelScale: 2.0
    ),
    expectedWindowBounds: CGRect(x: 100, y: 100, width: 420, height: 240),
    expectedDisplayId: 10,
    capturedDisplayId: 10,
    cropGlobalRect: edgeCue,
    maskRects: [edgeMask],
    maxPixels: 1048576,
    maxBytes: 524288
  )
  guard let ep = edgeProcessed else { fail("edge-clipped mask must succeed") }
  let edgeAudit = auditDecodedPNG(ep.pngData)
  assertTrue(edgeAudit.redPixels == 0 && edgeAudit.yellowPixels == 0 && edgeAudit.blueTopPixels > 0, "edge-clipped mask leaked sentinel or lost cue")
}

print("{\"ok\":true,\"matrixVerified\":\(matrixVerified)}")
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
    const result = JSON.parse(run.stdout.trim()) as { ok: boolean; matrixVerified: number }
    expect(result.ok).toBe(true)
    expect(result.matrixVerified).toBe(9)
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

  it('compiles assist_ax.m static element classifiers and proves positive AXImage cue and fail-closed exclusions without AX/TCC calls', async () => {
    const axSrc = await readFile(join(NATIVE_ASSIST_DIR, 'core/assist_ax.m'), 'utf8')
    const startIdx = axSrc.indexOf('static bool is_secure_control(')
    const endIdx = axSrc.indexOf('static bool ax_attr_is_empty_or_absent(')
    expect(startIdx).toBeGreaterThan(-1)
    expect(endIdx).toBeGreaterThan(startIdx)
    const classifierSlice = axSrc.slice(startIdx, endIdx)

    const probeM = join(workDir, 'ax_classifier_probe.m')
    const probeBin = join(workDir, 'ax_classifier_probe')
    await writeFile(
      probeM,
      `#import <Foundation/Foundation.h>
#include <stdbool.h>
#include <stdio.h>

${classifierSlice}

int main(void) {
  @autoreleasepool {
    bool allowCue = is_allowlisted_static_visual_cue_meta(@"AXImage", @"", @"fixture-static-visual-cue");
    bool allowCueSubrole = is_allowlisted_static_visual_cue_meta(@"AXImage", @"AXStaticVisualCue", @"fixture-static-visual-cue");
    bool denyOtherImg = is_allowlisted_static_visual_cue_meta(@"AXImage", @"", @"random-avatar");
    bool denyWrongRole = is_allowlisted_static_visual_cue_meta(@"AXStaticText", @"", @"fixture-static-visual-cue");
    bool denyBadSubrole = is_allowlisted_static_visual_cue_meta(@"AXImage", @"AXStatusIndicator", @"fixture-static-visual-cue");
    bool denySecure = is_secure_control(@"AXSecureTextField", @"", @"pw");
    bool denySheet = is_excluded_overlay_role(@"AXSheet");
    bool denyMenu = is_excluded_overlay_role(@"AXMenu");
    bool denyPopover = is_excluded_overlay_role(@"AXPopover");
    bool knownWebArea = is_known_container_role(@"AXWebArea");
    bool knownGroup = is_known_container_role(@"AXGroup");
    printf("{\\"allowCue\\":%s,\\"allowCueSubrole\\":%s,\\"denyOtherImg\\":%s,\\"denyWrongRole\\":%s,\\"denyBadSubrole\\":%s,\\"denySecure\\":%s,\\"denySheet\\":%s,\\"denyMenu\\":%s,\\"denyPopover\\":%s,\\"knownWebArea\\":%s,\\"knownGroup\\":%s}\\n",
      allowCue ? "true" : "false",
      allowCueSubrole ? "true" : "false",
      denyOtherImg ? "true" : "false",
      denyWrongRole ? "true" : "false",
      denyBadSubrole ? "true" : "false",
      denySecure ? "true" : "false",
      denySheet ? "true" : "false",
      denyMenu ? "true" : "false",
      denyPopover ? "true" : "false",
      knownWebArea ? "true" : "false",
      knownGroup ? "true" : "false");
  }
  return 0;
}
`,
    )
    const comp = spawnSync('clang', ['-Wall', '-Wextra', '-fobjc-arc', '-framework', 'Foundation', probeM, '-o', probeBin], {
      encoding: 'utf8',
      timeout: 30_000,
    })
    expect(comp.status, comp.stderr).toBe(0)
    const run = spawnSync(probeBin, [], { encoding: 'utf8', timeout: 10_000 })
    expect(run.status, run.stderr).toBe(0)
    expect(JSON.parse(run.stdout.trim())).toEqual({
      allowCue: true,
      allowCueSubrole: true,
      denyOtherImg: false,
      denyWrongRole: false,
      denyBadSubrole: false,
      denySecure: true,
      denySheet: true,
      denyMenu: true,
      denyPopover: true,
      knownWebArea: false,
      knownGroup: true,
    })
  }, 60_000)
})
