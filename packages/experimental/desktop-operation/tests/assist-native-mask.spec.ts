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
      timeout: 300_000,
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
  }, 360_000)

  it('compiles test-harness native helper cleanly and verifies ad-hoc signature', () => {
    const harnessDir = join(workDir, 'harness')
    const harnessBuild = spawnSync(process.execPath, [BUILD_SCRIPT, '--out', harnessDir, '--allow-test-harness'], {
      encoding: 'utf8',
      timeout: 300_000,
    })
    expect(harnessBuild.status, harnessBuild.stderr || harnessBuild.stdout).toBe(0)
    const harnessHelperBin = join(harnessDir, 'octopus-assist-helper')
    expect(spawnSync('/usr/bin/codesign', ['--force', '--sign', '-', '--timestamp=none', harnessHelperBin]).status).toBe(0)
    expect(spawnSync('/usr/bin/codesign', ['--verify', '--strict', harnessHelperBin]).status).toBe(0)
  }, 360_000)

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

/* 1. Wire JSON request validation, Audit50 #6 launch_ticket cap narrowing, & Finding #4 overflow/precision numeric safety (no traps). */
var acceptedFractionInputs = 0
var rejectedInvalidNumericCount = 0
var launchTicketCapCasesPassed = 0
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

  /* Exact finite positive JSON integer checks (mask2 item #3 / pure.log 22 inputs + overflow & float CFNumber).
     MUST reject all preserved decimal fractions in NSDecimalNumber and Foundation-rounded floats without trapping! */
  let dMin = CaptureMask.validateObserveAppRequest(
    reqObj: parseJsonObj(#"{"op":"observe_app","imageLimits":{"maxCropBytes":1,"maxCropPixels":1}}"#),
    launchMaxCropBytes: 4194304,
    launchMaxCropPixels: 4194304,
    effectiveImagePolicy: "masked"
  )
  assertTrue(dMin == .captureAllowed(limits: .init(maxCropBytes: 1, maxCropPixels: 1)), "min integer 1 must succeed")

  let dMax = CaptureMask.validateObserveAppRequest(
    reqObj: parseJsonObj(#"{"op":"observe_app","imageLimits":{"maxCropBytes":4194304,"maxCropPixels":4194304}}"#),
    launchMaxCropBytes: 4194304,
    launchMaxCropPixels: 4194304,
    effectiveImagePolicy: "masked"
  )
  assertTrue(dMax == .captureAllowed(limits: .init(maxCropBytes: 4194304, maxCropPixels: 4194304)), "hard max 4194304 must succeed")

  let fractionJsonLiterals = [
    /* 5 preserved NSDecimalNumber fractional inputs from mask2/pure.log */
    "1.00000000000000001",
    "65536.0000000000001",
    "524288.000000000001",
    "1048576.00000000001",
    "4194304.00000000001",
    /* 4 Foundation-rounded float inputs + 2 near-integer floats from mask2/pure.log */
    "524288.00000000001",
    "65536.000000000001",
    "1048576.0000000001",
    "4194304.0000000001",
    "65536.0000000000000001",
    "65535.9999999999999999",
    "1.25",
    "65536.5",
  ]
  for lit in fractionJsonLiterals {
    let rawJson = "{\"op\":\"observe_app\",\"imageLimits\":{\"maxCropBytes\":\(lit),\"maxCropPixels\":65536}}"
    let dec = CaptureMask.validateObserveAppRequest(
      reqObj: parseJsonObj(rawJson),
      launchMaxCropBytes: 4194304,
      launchMaxCropPixels: 4194304,
      effectiveImagePolicy: "masked"
    )
    if dec != .textOnly { acceptedFractionInputs += 1 }
    assertTrue(dec == .textOnly, "fractional JSON limit MUST be rejected to .textOnly: \(lit)")
    rejectedInvalidNumericCount += 1
  }
  assertTrue(acceptedFractionInputs == 0, "acceptedFractionInputs must be 0")

  let overflowCases = [
    #"{"op":"observe_app","imageLimits":{"maxCropBytes":4194305,"maxCropPixels":65536}}"#,
    #"{"op":"observe_app","imageLimits":{"maxCropBytes":0,"maxCropPixels":65536}}"#,
    #"{"op":"observe_app","imageLimits":{"maxCropBytes":-1,"maxCropPixels":65536}}"#,
    #"{"op":"observe_app","imageLimits":{"maxCropBytes":9223372036854775807,"maxCropPixels":65536}}"#,
    #"{"op":"observe_app","imageLimits":{"maxCropBytes":9223372036854775808,"maxCropPixels":65536}}"#,
    #"{"op":"observe_app","imageLimits":{"maxCropBytes":18446744073709551615,"maxCropPixels":65536}}"#,
    #"{"op":"observe_app","imageLimits":{"maxCropBytes":9007199254740993,"maxCropPixels":65536}}"#,
    #"{"op":"observe_app","imageLimits":{"maxCropBytes":1e300,"maxCropPixels":65536}}"#,
    #"{"op":"observe_app","imageLimits":{"maxCropBytes":-9223372036854775808,"maxCropPixels":65536}}"#,
    #"{"op":"observe_app","imageLimits":{"maxCropBytes":65536,"maxCropPixels":9223372036854775807}}"#,
    #"{"op":"observe_app","imageLimits":{"maxCropBytes":true,"maxCropPixels":65536}}"#,
    #"{"op":"observe_app","imageLimits":{"maxCropBytes":"65536","maxCropPixels":65536}}"#,
    #"{"op":"observe_app","imageLimits":{"maxCropBytes":65536,"maxCropPixels":65536,"fullWindow":true}}"#,
  ]
  for rawJson in overflowCases {
    let dec = CaptureMask.validateObserveAppRequest(
      reqObj: parseJsonObj(rawJson),
      launchMaxCropBytes: 4194304,
      launchMaxCropPixels: 4194304,
      effectiveImagePolicy: "masked"
    )
    assertTrue(dec == .textOnly, "malformed/overflowing limit must stay text-only without trapping: \(rawJson)")
    rejectedInvalidNumericCount += 1
  }
  assertTrue(CaptureMask.parseStrictPositiveInt(NSNumber(value: Int64.max), upperBound: Int.max) == nil, "Int64.max must be rejected cleanly")
  assertTrue(CaptureMask.parseStrictPositiveInt(NSNumber(value: Int64(9007199254740993)), upperBound: Int.max) == nil, "2^53+1 imprecise Double must be rejected cleanly")
  assertTrue(CaptureMask.parseStrictPositiveInt(NSNumber(value: Double(65536.0)), upperBound: 4194304) == nil, "float CFNumber 65536.0 must be rejected cleanly")
  assertTrue(CaptureMask.parseStrictPositiveInt(NSDecimalNumber(string: "65536.0000000000001"), upperBound: 4194304) == nil, "NSDecimalNumber fraction must be rejected cleanly")
  assertTrue(CaptureMask.parseStrictPositiveInt(NSNumber(value: 65536), upperBound: 4194304) == 65536, "normal integer NSNumber must pass")

  /* Validate canonical positive UInt64 layout revision syntax ("<windowIncarnation>:<monotonicLayoutSeq>"). */
  for goodRev in ["1:1", "42:999", "18446744073709551615:18446744073709551615"] {
    assertTrue(CaptureMask.isValidLayoutRevision(goodRev), "expected valid layoutRevision: \(goodRev)")
  }
  for badRev in ["", "1", "1:2:3", "0:1", "1:0", "01:1", "1:01", "-1:1", "1:+2", " 1:1", "1:1 ", "1:18446744073709551616", "1:abc"] {
    assertTrue(!CaptureMask.isValidLayoutRevision(badRev), "expected invalid layoutRevision: \(badRev)")
  }

  /* Audit50 Item #6: effective launch_ticket image cap forwarding & sealed ceiling intersection (positive + negative cases). */
  let sealedEnabledManifest = Data(#"{"schemaVersion":1,"files":{},"sealedPolicy":{"guideEnabled":true,"imageAssistEnabled":true,"maxCropBytes":600,"maxCropPixels":65536}}"#.utf8)
  let sealedDefaultCapsManifest = Data(#"{"schemaVersion":1,"files":{},"sealedPolicy":{"guideEnabled":true,"imageAssistEnabled":true}}"#.utf8)
  let sealedDisabledManifest = Data(#"{"schemaVersion":1,"files":{},"sealedPolicy":{"guideEnabled":true,"imageAssistEnabled":false,"maxCropBytes":600,"maxCropPixels":65536}}"#.utf8)
  let sealedGuideOffManifest = Data(#"{"schemaVersion":1,"files":{},"sealedPolicy":{"guideEnabled":false,"imageAssistEnabled":true,"maxCropBytes":600,"maxCropPixels":65536}}"#.utf8)
  let sealedNoPolicyManifest = Data(#"{"schemaVersion":1,"files":{}}"#.utf8)
  let sealedFractionalCapManifest = Data(#"{"schemaVersion":1,"files":{},"sealedPolicy":{"guideEnabled":true,"imageAssistEnabled":true,"maxCropBytes":600.0000000000001,"maxCropPixels":65536}}"#.utf8)
  let sealedZeroCapManifest = Data(#"{"schemaVersion":1,"files":{},"sealedPolicy":{"guideEnabled":true,"imageAssistEnabled":true,"maxCropBytes":0,"maxCropPixels":65536}}"#.utf8)
  let sealedMalformedManifest = Data("not-json".utf8)

  /* Positive 1: Host narrows below sealed ceiling (Audit50 cli.log narrow-native: 500 under 600 ceiling) -> forwards 500 & 32768! */
  let pNarrow = CaptureMask.resolveEffectiveLaunchImagePolicyAndCaps(
    requestedImagePolicy: "masked",
    launchMaxCropBytes: 500,
    launchMaxCropPixels: 32768,
    manifestData: sealedEnabledManifest,
    inSealedAppBundle: true
  )
  assertTrue(pNarrow == .init(imagePolicy: "masked", limits: .init(maxCropBytes: 500, maxCropPixels: 32768)), "narrowed Host caps must be preserved")
  var ticketNarrow: [String: Any] = ["type": "launch_ticket", "imagePolicy": "masked"]
  CaptureMask.applyLaunchImagePolicyToTicket(&ticketNarrow, resolved: pNarrow)
  assertTrue((ticketNarrow["imagePolicy"] as? String) == "masked" && (ticketNarrow["maxCropBytes"] as? Int) == 500 && (ticketNarrow["maxCropPixels"] as? Int) == 32768, "launch_ticket must forward exact Worker field names maxCropBytes/maxCropPixels")
  /* And observe_app accepts Worker requesting the forwarded narrowed caps! */
  assertTrue(
    CaptureMask.validateObserveAppRequest(
      reqObj: parseJsonObj(#"{"op":"observe_app","imageLimits":{"maxCropBytes":500,"maxCropPixels":32768}}"#),
      launchMaxCropBytes: pNarrow.limits?.maxCropBytes,
      launchMaxCropPixels: pNarrow.limits?.maxCropPixels,
      effectiveImagePolicy: pNarrow.imagePolicy
    ) == .captureAllowed(limits: .init(maxCropBytes: 500, maxCropPixels: 32768)),
    "observe_app must accept forwarded narrowed caps"
  )
  launchTicketCapCasesPassed += 1

  /* Positive 2: Host matches sealed ceiling exactly (600, 65536). */
  let pExact = CaptureMask.resolveEffectiveLaunchImagePolicyAndCaps(
    requestedImagePolicy: "masked",
    launchMaxCropBytes: 600,
    launchMaxCropPixels: 65536,
    manifestData: sealedEnabledManifest,
    inSealedAppBundle: true
  )
  assertTrue(pExact == .init(imagePolicy: "masked", limits: .init(maxCropBytes: 600, maxCropPixels: 65536)), "matching ceiling caps must succeed")
  launchTicketCapCasesPassed += 1

  /* Positive/Narrowing 3: Host attempts to widen above sealed ceiling (900 > 600, 200000 > 65536) -> clamped down to sealed ceiling (600, 65536)! */
  let pClamp = CaptureMask.resolveEffectiveLaunchImagePolicyAndCaps(
    requestedImagePolicy: "masked",
    launchMaxCropBytes: 900,
    launchMaxCropPixels: 200000,
    manifestData: sealedEnabledManifest,
    inSealedAppBundle: true
  )
  assertTrue(pClamp == .init(imagePolicy: "masked", limits: .init(maxCropBytes: 600, maxCropPixels: 65536)), "widening Host caps must be clamped to sealed ceiling")
  var ticketClamp: [String: Any] = ["type": "launch_ticket"]
  CaptureMask.applyLaunchImagePolicyToTicket(&ticketClamp, resolved: pClamp)
  assertTrue((ticketClamp["maxCropBytes"] as? Int) == 600 && (ticketClamp["maxCropPixels"] as? Int) == 65536, "clamped caps must be forwarded to launch_ticket")
  launchTicketCapCasesPassed += 1

  /* Positive 4: Sealed policy omits explicit crop caps -> defaults to sealed default ceiling (524288, 1048576) and clamps Host. */
  let pDefSeal = CaptureMask.resolveEffectiveLaunchImagePolicyAndCaps(
    requestedImagePolicy: "masked",
    launchMaxCropBytes: 1000000,
    launchMaxCropPixels: 500000,
    manifestData: sealedDefaultCapsManifest,
    inSealedAppBundle: true
  )
  assertTrue(pDefSeal == .init(imagePolicy: "masked", limits: .init(maxCropBytes: 524288, maxCropPixels: 500000)), "omitted sealed caps must default to 524288/1048576 ceiling")
  launchTicketCapCasesPassed += 1

  /* Positive 5: Standalone non-bundle harness without sealedPolicy narrows against hard helper caps. */
  let pHarness = CaptureMask.resolveEffectiveLaunchImagePolicyAndCaps(
    requestedImagePolicy: "masked",
    launchMaxCropBytes: 500,
    launchMaxCropPixels: 65536,
    manifestData: sealedNoPolicyManifest,
    inSealedAppBundle: false
  )
  assertTrue(pHarness == .init(imagePolicy: "masked", limits: .init(maxCropBytes: 500, maxCropPixels: 65536)), "standalone harness without sealedPolicy must forward valid narrowed caps")
  launchTicketCapCasesPassed += 1

  /* Negative 1-9: Disabled sealed policy, guide off, missing sealedPolicy in bundle, nil manifest in bundle,
     malformed/fractional/zero sealed caps, missing/zero/over-hard-max Host caps, or text-only requested -> ALL fail closed to text-only with NO caps in launch_ticket! */
  let negativeLaunchCases: [(String, CaptureMask.EffectiveLaunchImagePolicy)] = [
    ("sealedImageDisabled", CaptureMask.resolveEffectiveLaunchImagePolicyAndCaps(requestedImagePolicy: "masked", launchMaxCropBytes: 500, launchMaxCropPixels: 65536, manifestData: sealedDisabledManifest, inSealedAppBundle: true)),
    ("sealedGuideOff", CaptureMask.resolveEffectiveLaunchImagePolicyAndCaps(requestedImagePolicy: "masked", launchMaxCropBytes: 500, launchMaxCropPixels: 65536, manifestData: sealedGuideOffManifest, inSealedAppBundle: true)),
    ("bundleMissingSealedPolicy", CaptureMask.resolveEffectiveLaunchImagePolicyAndCaps(requestedImagePolicy: "masked", launchMaxCropBytes: 500, launchMaxCropPixels: 65536, manifestData: sealedNoPolicyManifest, inSealedAppBundle: true)),
    ("bundleNilManifest", CaptureMask.resolveEffectiveLaunchImagePolicyAndCaps(requestedImagePolicy: "masked", launchMaxCropBytes: 500, launchMaxCropPixels: 65536, manifestData: nil, inSealedAppBundle: true)),
    ("sealedFractionalCap", CaptureMask.resolveEffectiveLaunchImagePolicyAndCaps(requestedImagePolicy: "masked", launchMaxCropBytes: 500, launchMaxCropPixels: 65536, manifestData: sealedFractionalCapManifest, inSealedAppBundle: true)),
    ("sealedZeroCap", CaptureMask.resolveEffectiveLaunchImagePolicyAndCaps(requestedImagePolicy: "masked", launchMaxCropBytes: 500, launchMaxCropPixels: 65536, manifestData: sealedZeroCapManifest, inSealedAppBundle: true)),
    ("sealedMalformedJson", CaptureMask.resolveEffectiveLaunchImagePolicyAndCaps(requestedImagePolicy: "masked", launchMaxCropBytes: 500, launchMaxCropPixels: 65536, manifestData: sealedMalformedManifest, inSealedAppBundle: true)),
    ("missingHostBytes", CaptureMask.resolveEffectiveLaunchImagePolicyAndCaps(requestedImagePolicy: "masked", launchMaxCropBytes: nil, launchMaxCropPixels: 65536, manifestData: sealedEnabledManifest, inSealedAppBundle: true)),
    ("zeroHostPixels", CaptureMask.resolveEffectiveLaunchImagePolicyAndCaps(requestedImagePolicy: "masked", launchMaxCropBytes: 500, launchMaxCropPixels: 0, manifestData: sealedEnabledManifest, inSealedAppBundle: true)),
    ("overHardMaxHostBytes", CaptureMask.resolveEffectiveLaunchImagePolicyAndCaps(requestedImagePolicy: "masked", launchMaxCropBytes: CaptureMask.hardMaxCropBytes + 1, launchMaxCropPixels: 65536, manifestData: sealedEnabledManifest, inSealedAppBundle: true)),
    ("requestedTextOnly", CaptureMask.resolveEffectiveLaunchImagePolicyAndCaps(requestedImagePolicy: "text-only", launchMaxCropBytes: 500, launchMaxCropPixels: 65536, manifestData: sealedEnabledManifest, inSealedAppBundle: true)),
  ]
  for (name, res) in negativeLaunchCases {
    assertTrue(res == .init(imagePolicy: "text-only", limits: nil), "negative sealed ceiling case '\(name)' must fail closed to text-only with nil limits")
    var t: [String: Any] = ["type": "launch_ticket", "maxCropBytes": 999, "maxCropPixels": 999]
    CaptureMask.applyLaunchImagePolicyToTicket(&t, resolved: res)
    assertTrue((t["imagePolicy"] as? String) == "text-only" && t["maxCropBytes"] == nil && t["maxCropPixels"] == nil, "negative case '\(name)' must strip caps and set text-only on launch_ticket")
    launchTicketCapCasesPassed += 1
  }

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

  assertTrue(
    CaptureMask.validateObserveAppRequest(
      reqObj: parseJsonObj(#"{"op":"observe_app","requestId":1}"#),
      launchMaxCropBytes: nil,
      launchMaxCropPixels: nil,
      effectiveImagePolicy: "text-only"
    ) == .textOnly,
    "multiplexed requestId on text-only observe_app must succeed"
  )
  assertTrue(
    CaptureMask.validateObserveAppRequest(
      reqObj: parseJsonObj(#"{"op":"observe_app","requestId":42,"imageLimits":{"maxCropBytes":65536,"maxCropPixels":65536}}"#),
      launchMaxCropBytes: 524288,
      launchMaxCropPixels: 1048576,
      effectiveImagePolicy: "masked"
    ) == .captureAllowed(limits: .init(maxCropBytes: 65536, maxCropPixels: 65536)),
    "multiplexed requestId with narrowing imageLimits must succeed"
  )
  for badReqIdJson in [
    #"{"op":"observe_app","requestId":"1"}"#,
    #"{"op":"observe_app","requestId":0}"#,
    #"{"op":"observe_app","requestId":-1}"#,
    #"{"op":"observe_app","requestId":1.5}"#,
    #"{"op":"observe_app","requestId":true}"#,
  ] {
    let dBadReq = CaptureMask.validateObserveAppRequest(
      reqObj: parseJsonObj(badReqIdJson),
      launchMaxCropBytes: 524288,
      launchMaxCropPixels: 1048576,
      effectiveImagePolicy: "text-only"
    )
    if case .rejectForbidden = dBadReq {
      /* expected */
    } else {
      fail("invalid requestId payload was not rejected: \(badReqIdJson)")
    }
  }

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
      "layoutRevision": "1:1",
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
  assertTrue(cands.count == 1 && cands[0].cgWindowId == 42 && cands[0].layoutDigest == "abc123layout" && cands[0].layoutRevision == "1:1", "visual candidate + layoutDigest + layoutRevision parsed")
}

/* 3. Eligibility, layoutRevision requirement, and multi-window scopeComplete checks. */
func makeCandidate(
  winIdx: Int = 0,
  cgWinId: UInt32 = 101,
  winRect: CaptureMask.RectSpec = .init(x: 100, y: 100, width: 420, height: 240),
  enumComplete: Bool = true,
  unknownChild: Bool = false,
  missingMask: Bool = false,
  sheets: Bool = false,
  layoutDigest: String = "digest_v1",
  layoutRevision: String = "1:1",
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
    layoutRevision: layoutRevision,
    visualCues: cues,
    maskRects: masks
  )
}

do {
  assertTrue(CaptureMask.selectEligibleVisualCrop(windows: [makeCandidate()]) != nil, "valid single cue must select")
  assertTrue(CaptureMask.selectEligibleVisualCrop(windows: [makeCandidate()], scopeComplete: false) == nil, "scopeComplete=false must reject capture")
  assertTrue(CaptureMask.selectEligibleVisualCrop(windows: [makeCandidate(layoutRevision: "")]) == nil, "missing layoutRevision must return nil")
  assertTrue(CaptureMask.selectEligibleVisualCrop(windows: [makeCandidate(layoutRevision: "01:1")]) == nil, "malformed layoutRevision must return nil")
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

/* 4. Finding #1 & #4 counterexamples at 1x, 2x, 3x: exact positive vs +1pt X/Y, +/-0.25pt subpixel,
      +/-1px dimension, changedChild, scaleDrift, beyond2pt, AND transientMoveRestored (field shifts 6pt
      into cue during capture and returns to exact original geometry before post-capture sample; monotonic
      AXOctopusLayoutRevision advances 1:1 -> 1:3 -> MUST discard with 0 exposed red pixels!). */
var driftCounterexamplesPassed = 0
for scale in [1.0, 2.0, 3.0] {
  for kind in ["exact", "shiftX1", "shiftY1", "subpixelPlus", "subpixelMinus", "dimPlus1", "dimMinus1", "changedChild", "scaleDrift", "beyond2pt", "transientMoveRestored", "preLayoutRevDrift"] {
    let dx: Double = (kind == "shiftX1") ? 1.0 : (kind == "subpixelPlus" ? 0.25 : (kind == "subpixelMinus" ? -0.25 : (kind == "beyond2pt" ? 2.0 : 0.0)))
    let dy: Double = (kind == "shiftY1") ? 1.0 : (kind == "subpixelPlus" ? 0.25 : 0.0)
    let extraW: Int = (kind == "dimPlus1") ? 1 : (kind == "dimMinus1" ? -1 : 0)
    let movedWin = CGRect(x: 100.0 + dx, y: 100.0 + dy, width: 420.0, height: 240.0)
    let movedCue = CGRect(x: 260.0 + dx, y: 160.0 + dy, width: 120.0, height: 60.0)
    let origRed = CaptureMask.MaskRect(x: 240.0, y: 160.0, width: 20.0, height: 60.0, reason: "secure_field")
    let shiftChildInCapture: Double = (kind == "changedChild" || kind == "transientMoveRestored") ? 6.0 : 0.0
    let liveRed = CaptureMask.MaskRect(x: 240.0 + dx + shiftChildInCapture, y: 160.0 + dy, width: 20.0, height: 60.0, reason: "secure_field")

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

    var capCalled = 0
    let deps = CaptureMask.CapturePipelineDependencies(
      isOsSupported: { true },
      checkPermissions: { (true, true) },
      isActiveAndUnrevoked: { $0 == 7 },
      verifyTargetFixtureIdentity: { .init(ok: true, cdHash: "deadbeef01") },
      validateWindowForCapture: { plan, disp, _, _ in
        if disp == 0 {
          let preRev = (kind == "preLayoutRevDrift") ? "1:2" : plan.layoutRevision
          return .init(ok: true, displayId: 77, pointPixelScale: scale, layoutDigest: plan.layoutDigest, layoutRevision: preRev, windowBounds: plan.windowBounds)
        }
        /* For transientMoveRestored: windowBounds and layoutDigest match restored geometry, ONLY layoutRevision bumped 1:1 -> 1:3! */
        let postDigest = (kind == "changedChild") ? "digest_child_moved_6pt" : plan.layoutDigest
        let postRev = (kind == "transientMoveRestored") ? "1:3" : plan.layoutRevision
        let postScale = (kind == "scaleDrift") ? (scale == 1.0 ? 2.0 : 1.0) : scale
        return .init(ok: true, displayId: 77, pointPixelScale: postScale, layoutDigest: postDigest, layoutRevision: postRev, windowBounds: movedWin)
      },
      captureRawWindow: { _, _, _, stillActive in
        capCalled += 1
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
      if kind == "preLayoutRevDrift" {
        assertTrue(capCalled == 0, "preLayoutRevDrift must abort before captureRawWindow")
      }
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
      validateWindowForCapture: { plan, expectedDisp, _, _ in
        let d: UInt32 = expectedDisp == 0 ? 77 : expectedDisp
        return .init(ok: true, displayId: d, pointPixelScale: scale, layoutDigest: plan.layoutDigest, layoutRevision: plan.layoutRevision, windowBounds: plan.windowBounds)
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

/* 6. Mask2 Item #1: real closure-order final handoff revalidation (all 13 handoff.inc cases + during-send-revoke).
      Proves 0 stale masked submissions even when Pause/Stop/ownership-loss/seq-advance/deadline occur INSIDE checkPermissions()! */
var handoffCasesPassed = 0
var staleMaskedPublished = 0
do {
  let textBytes = Data(#"{"ok":true,"revocationSeq":7,"windows":[]}"#.utf8)
  let maskedBytes = Data(#"{"ok":true,"revocationSeq":7,"windows":[],"maskedView":{"pngBase64":"SECRET"}}"#.utf8)
  let buildRev: (UInt64) -> Data = { seq in Data("{\"ok\":false,\"error\":\"revoked_during_observation\",\"revocationSeq\":\(seq),\"windows\":[]}".utf8) }

  let handoffScenarios = [
    "ok",
    "screen",
    "accessibility",
    "before-pause",
    "before-stop",
    "before-lost",
    "before-advance",
    "before-timeout",
    "during-perm-pause",
    "during-perm-stop",
    "during-perm-lost",
    "during-perm-advance",
    "during-perm-timeout",
    "during-send-revoke",
  ]

  for scenario in handoffScenarios {
    var running = true
    var paused = false
    var stopped = false
    var lost = false
    var seq: UInt64 = 7
    var nowNs: UInt64 = 100
    let deadlineNs: UInt64 = 500
    var axOk = true
    var srOk = true

    switch scenario {
    case "screen": srOk = false
    case "accessibility": axOk = false
    case "before-pause": paused = true
    case "before-stop": stopped = true; running = false
    case "before-lost": lost = true
    case "before-advance": seq = 9
    case "before-timeout": nowNs = 600
    default: break
    }

    var snapCalls = 0
    var permCalls = 0
    var sentFrames: [Data] = []

    let snapshotAuthority: () -> CaptureMask.FinalAuthoritySnapshot = {
      snapCalls += 1
      let timedOut = nowNs >= deadlineNs
      let hardStopped = stopped || !running || timedOut
      let grantActive = !hardStopped && !paused && !lost
      return CaptureMask.FinalAuthoritySnapshot(
        grantActive: grantActive,
        hardStopped: hardStopped,
        currentRevocationSeq: seq
      )
    }

    let checkPermissions: () -> Bool = {
      permCalls += 1
      switch scenario {
      case "during-perm-pause": paused = true
      case "during-perm-stop": stopped = true; running = false
      case "during-perm-lost": lost = true
      case "during-perm-advance": seq = 9
      case "during-perm-timeout": nowNs = 600
      default: break
      }
      return axOk && srOk
    }

    let res = CaptureMask.dispatchObserveAppReply(
      textOnlyData: textBytes,
      maskedData: maskedBytes,
      expectedRevocationSeq: 7,
      snapshotAuthority: snapshotAuthority,
      checkPermissions: checkPermissions,
      buildRevokedData: buildRev,
      sendData: { payload in
        if scenario == "during-send-revoke" {
          stopped = true
          running = false
          /* Mirrors main.swift final check directly before assist_send_frame! */
          let finalCheck = snapshotAuthority()
          if finalCheck.hardStopped || !finalCheck.grantActive || finalCheck.currentRevocationSeq != 7 {
            return false
          }
        }
        sentFrames.append(payload)
        return true
      }
    )

    let sentMasked = sentFrames.contains(where: { String(data: $0, encoding: .utf8)?.contains("pngBase64") == true })
    if scenario != "ok" && sentMasked {
      staleMaskedPublished += 1
    }

    switch scenario {
    case "ok":
      assertTrue(res == .sentMasked && sentFrames == [maskedBytes] && snapCalls == 2 && permCalls == 1, "handoff ok failed")
    case "screen", "accessibility":
      assertTrue(res == .sentTextFallback && sentFrames == [textBytes] && permCalls == 1 && snapCalls == 2, "handoff perm fallback failed: \(scenario)")
    case "before-pause", "before-lost", "before-advance":
      assertTrue(res == .sentRevoked && sentFrames.count == 1 && !sentMasked && permCalls == 0, "handoff before-revoke failed: \(scenario)")
    case "before-stop", "before-timeout":
      assertTrue(res == .droppedStopped && sentFrames.isEmpty && permCalls == 0, "handoff before-hardstop failed: \(scenario)")
    case "during-perm-pause", "during-perm-lost", "during-perm-advance":
      assertTrue(res == .sentRevoked && sentFrames.count == 1 && !sentMasked && permCalls == 1 && snapCalls >= 2, "handoff during-perm-revoke MUST send revoked, never masked: \(scenario)")
    case "during-perm-stop", "during-perm-timeout":
      assertTrue(res == .droppedStopped && sentFrames.isEmpty && permCalls == 1 && snapCalls == 2, "handoff during-perm-hardstop MUST drop, never send masked: \(scenario)")
    case "during-send-revoke":
      assertTrue(res == .sendFailed && sentFrames.isEmpty && !sentMasked, "handoff during-send-revoke must not emit frame")
    default:
      fail("unexpected scenario: \(scenario)")
    }
    handoffCasesPassed += 1
  }
  assertTrue(staleMaskedPublished == 0, "staleMaskedPublished must be 0")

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
      validateWindowForCapture: { plan, _, _, _ in
        valCalls += 1
        if valCalls == 1 {
          return .init(ok: preWinOk, displayId: preDisp, pointPixelScale: 2.0, layoutDigest: plan.layoutDigest, layoutRevision: plan.layoutRevision, windowBounds: plan.windowBounds)
        }
        return .init(ok: postWinOk, displayId: postDisp, pointPixelScale: 2.0, layoutDigest: plan.layoutDigest, layoutRevision: plan.layoutRevision, windowBounds: plan.windowBounds)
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
      scopeComplete: true,
      limits: limits,
      expectedRevocationSeq: 3,
      captureDeadlineNs: assist_monotonic_ns() + 5_000_000_000,
      deps: deps
    )
    return (res, capCalls)
  }

  assertTrue(runCase().out != nil, "baseline must succeed")
  let incompleteScope = CaptureMask.captureEligibleMaskedView(
    candidates: [cand],
    scopeComplete: false,
    limits: .init(maxCropBytes: 524288, maxCropPixels: 1048576),
    expectedRevocationSeq: 3,
    captureDeadlineNs: assist_monotonic_ns() + 5_000_000_000,
    deps: CaptureMask.CapturePipelineDependencies(
      isOsSupported: { true },
      checkPermissions: { (true, true) },
      isActiveAndUnrevoked: { _ in true },
      verifyTargetFixtureIdentity: { .init(ok: true, cdHash: "aa11") },
      validateWindowForCapture: { plan, _, _, _ in .init(ok: true, displayId: 10, pointPixelScale: 2.0, layoutDigest: plan.layoutDigest, layoutRevision: plan.layoutRevision, windowBounds: plan.windowBounds) },
      captureRawWindow: { _, _, _, _ in fail("scopeComplete=false must never call captureRawWindow") }
    )
  )
  assertTrue(incompleteScope == nil, "scopeComplete=false must discard before capture")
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

print("{\"ok\":true,\"matrixVerified\":\(matrixVerified),\"driftCounterexamplesPassed\":\(driftCounterexamplesPassed),\"handoffCasesPassed\":\(handoffCasesPassed),\"staleMaskedPublished\":\(staleMaskedPublished),\"acceptedFractionInputs\":\(acceptedFractionInputs),\"rejectedInvalidNumericCount\":\(rejectedInvalidNumericCount),\"launchTicketCapCasesPassed\":\(launchTicketCapCasesPassed)}")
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
      { encoding: 'utf8', timeout: 180_000 },
    )
    expect(compile.status, compile.stderr || compile.stdout).toBe(0)

    const run = spawnSync(runnerBin, [], { encoding: 'utf8', timeout: 30_000 })
    expect(run.status, run.stderr || run.stdout).toBe(0)
    const result = JSON.parse(run.stdout.trim()) as {
      ok: boolean
      matrixVerified: number
      driftCounterexamplesPassed: number
      handoffCasesPassed: number
      staleMaskedPublished: number
      acceptedFractionInputs: number
      rejectedInvalidNumericCount: number
      launchTicketCapCasesPassed: number
    }
    expect(result.ok).toBe(true)
    expect(result.matrixVerified).toBe(9)
    expect(result.driftCounterexamplesPassed).toBe(36)
    expect(result.handoffCasesPassed).toBe(14)
    expect(result.staleMaskedPublished).toBe(0)
    expect(result.acceptedFractionInputs).toBe(0)
    expect(result.rejectedInvalidNumericCount).toBe(26)
    expect(result.launchTicketCapCasesPassed).toBe(16)
  }, 240_000)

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

  it('compiles real assist_ax.m multi-window collector, layout re-audit, and deadline checks against isolated AX dictionaries', async () => {
    const axSrc = await readFile(join(NATIVE_ASSIST_DIR, 'core/assist_ax.m'), 'utf8')

    const strStart = axSrc.indexOf('static NSString *ax_copy_string_strict(')
    const strEnd = axSrc.indexOf('static bool ax_copy_frame_strict(')
    const predStart = axSrc.indexOf('static bool is_secure_control(')
    const predEnd = axSrc.indexOf('static uint32_t ax_window_cg_id(', predStart)
    const pathStart = axSrc.indexOf('static bool path_has_dot_segments(')
    const collectorEnd = axSrc.indexOf('char *assist_collect_app_controls_scoped_json(')
    const auditStart = axSrc.indexOf('static void audit_window_visual_layout_only(')
    const auditEnd = axSrc.indexOf('bool assist_validate_window_for_capture(')

    expect(strStart).toBeGreaterThan(-1)
    expect(strEnd).toBeGreaterThan(strStart)
    expect(predStart).toBeGreaterThan(-1)
    expect(predEnd).toBeGreaterThan(predStart)
    expect(pathStart).toBeGreaterThan(-1)
    expect(collectorEnd).toBeGreaterThan(pathStart)
    expect(auditStart).toBeGreaterThan(-1)
    expect(auditEnd).toBeGreaterThan(auditStart)

    const slice = [
      axSrc.slice(strStart, strEnd),
      axSrc.slice(predStart, predEnd),
      axSrc.slice(pathStart, collectorEnd),
      axSrc.slice(auditStart, auditEnd),
    ]
      .join('\n')
      .replaceAll('AXUIElementCopyAttributeValue', 'fakeAxCopy')
      .replaceAll('AXUIElementCreateApplication', 'fakeAxCreateApp')
      .replaceAll('AXUIElementSetMessagingTimeout', 'fakeAxSetTimeout')
      .replaceAll('AXIsProcessTrusted', 'fakeAxTrusted')
      .replaceAll('assist_get_process_info', 'fakeGetProcInfo')

    /* External guard: prove the inert probe has zero live AX, CGWindow, or process/signal APIs. */
    expect(slice).not.toMatch(/AXUIElementCopy|AXUIElementCreate|AXIsProcess|CGWindow|kill\(|signal\(/)

    const probeM = join(workDir, 'inert_ax_dict_probe.m')
    const probeBin = join(workDir, 'inert_ax_dict_probe')
    await writeFile(
      probeM,
      `#import <CommonCrypto/CommonDigest.h>
#import <Foundation/Foundation.h>
#include <errno.h>
#include <limits.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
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
#define kAXWindowsAttribute CFSTR("windows")
#define kAXMinimizedAttribute CFSTR("minimized")
#define kAXDocumentAttribute CFSTR("doc")
#define kAXMenuBarAttribute CFSTR("menubar")
#define AXUIElementGetTypeID CFDictionaryGetTypeID

typedef struct {
  uint64_t start_sec;
  uint64_t start_usec;
  char path[1024];
} AssistProcessInfo;

static _Atomic bool g_stop_flag = false;
static _Atomic bool g_paused_flag = false;
static _Atomic bool g_ownership_lost_flag = false;
static pthread_mutex_t g_obs_registry_mutex = PTHREAD_MUTEX_INITIALIZER;
static uint64_t g_obs_generation = 0;

static int g_value_requests = 0;
static int g_layout_rev_requests = 0;
static int g_total_ax_calls = 0;
static uint64_t g_fake_now_ns = 1000ULL;
static uint64_t g_clock_bump_after_role = 0ULL;
static int g_calls_after_deadline = 0;
static uint64_t g_active_probe_deadline = 0ULL;
static NSDictionary *g_fake_app = nil;

static uint64_t assist_monotonic_ns(void) { return g_fake_now_ns; }

static bool capture_deadline_or_revoked(uint64_t seq, uint64_t dl) {
  (void)seq;
  return atomic_load(&g_stop_flag) || atomic_load(&g_paused_flag) || atomic_load(&g_ownership_lost_flag)
    || (dl > 0 && assist_monotonic_ns() >= dl);
}

static bool fakeAxTrusted(void) { return true; }
static bool fakeGetProcInfo(int32_t pid, AssistProcessInfo *out) {
  (void)pid;
  out->start_sec = 100;
  out->start_usec = 200;
  strlcpy(out->path, "/private/tmp/inert", sizeof(out->path));
  return true;
}
static AXUIElementRef fakeAxCreateApp(int32_t pid) {
  (void)pid;
  return (AXUIElementRef)CFRetain((__bridge CFTypeRef)g_fake_app);
}
static void fakeAxSetTimeout(AXUIElementRef el, float sec) { (void)el; (void)sec; }
static void clear_observed_controls_locked(void) {}
static bool register_observed_window(
  int32_t pid, uint64_t start_sec, uint64_t start_usec, int32_t window_index,
  uint32_t cg_window_id, AXUIElementRef window_ref, NSString *window_title,
  NSString *document, const char *layout_digest, const char *layout_revision, CGRect bounds
) {
  (void)pid; (void)start_sec; (void)start_usec; (void)window_index; (void)cg_window_id;
  (void)window_ref; (void)window_title; (void)document; (void)layout_digest; (void)layout_revision; (void)bounds;
  return true;
}

static char *json_object_to_cstr(id obj) {
  NSData *data = [NSJSONSerialization dataWithJSONObject:obj options:NSJSONWritingSortedKeys error:nil];
  if (data == nil) return strdup("{\\"ok\\":false}");
  char *buf = (char *)malloc(data.length + 1);
  memcpy(buf, data.bytes, data.length);
  buf[data.length] = '\\0';
  return buf;
}

static uint32_t ax_window_cg_id(AXUIElementRef win) {
  NSDictionary *obj = (__bridge NSDictionary *)win;
  NSNumber *n = obj[@"cgId"];
  return n != nil ? n.unsignedIntValue : 101;
}

static AXError fakeAxCopy(CFTypeRef e, CFStringRef a, CFTypeRef *res) {
  NSDictionary *obj = (__bridge NSDictionary *)e;
  NSString *key = (__bridge NSString *)a;
  if (g_active_probe_deadline > 0 && g_fake_now_ns >= g_active_probe_deadline) {
    g_calls_after_deadline++;
  }
  g_total_ax_calls++;
  if ([key isEqualToString:@"value"]) g_value_requests++;
  if ([key isEqualToString:@"AXOctopusLayoutRevision"]) g_layout_rev_requests++;
  if ([obj[@"fail"] isEqual:key]) return kAXErrorCannotComplete;
  id value = obj[key];
  if ([key isEqualToString:@"AXOctopusLayoutRevision"] && [value isKindOfClass:[NSMutableArray class]]) {
    NSMutableArray *seqArr = (NSMutableArray *)value;
    if (seqArr.count > 0) {
      id first = seqArr[0];
      if (seqArr.count > 1) [seqArr removeObjectAtIndex:0];
      value = first;
    } else {
      value = nil;
    }
  }
  if ([key isEqualToString:@"role"] && g_clock_bump_after_role > 0) {
    g_fake_now_ns += g_clock_bump_after_role;
  }
  if (value == nil) return kAXErrorAttributeUnsupported;
  *res = CFRetain((__bridge CFTypeRef)value);
  return kAXErrorSuccess;
}

static bool ax_copy_frame_strict(CFTypeRef e, CGRect *r) {
  NSDictionary *obj = (__bridge NSDictionary *)e;
  if ([obj[@"fail"] isEqual:@"frame"]) return false;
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

static bool control_supports_standard_ax_value_write(CFTypeRef e) {
  return [(__bridge NSDictionary *)e objectForKey:@"stdWrite"] != nil;
}

#define sha256_hex_nsstring(...) ((void)0)
#define register_observed_control(...) ((void)0)

${slice}

static NSDictionary *runTrial(NSDictionary *el, bool collectVisual) {
  g_value_requests = 0;
  g_clock_bump_after_role = 0;
  g_active_probe_deadline = 0;
  g_calls_after_deadline = 0;
  g_fake_now_ns = 1000ULL;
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

static NSDictionary *runMultiWindowCollect(NSArray *windows, bool collectVisual) {
  g_value_requests = 0;
  g_layout_rev_requests = 0;
  g_clock_bump_after_role = 0;
  g_active_probe_deadline = 0;
  g_calls_after_deadline = 0;
  g_fake_now_ns = 1000ULL;
  g_fake_app = @{@"windows": windows};
  const char *allowedDocs[] = { "file:///private/tmp/octopus-fixture/form.draft", "file:///private/tmp/octopus-fixture/notes.draft" };
  const char *roles[] = { "AXTextField" };
  const char *ids[] = { "fixture-field" };
  uint64_t secReads = 0;
  char *raw = assist_collect_app_controls_scoped_visual_json(
    1234, 1000, 400, true, collectVisual, 0,
    allowedDocs, 2, roles, ids, 1, &secReads
  );
  NSData *d = [NSData dataWithBytes:raw length:strlen(raw)];
  free(raw);
  NSDictionary *parsed = [NSJSONSerialization JSONObjectWithData:d options:0 error:nil];
  NSArray *outWins = parsed[@"windows"] ?: @[];
  int totalCues = 0;
  int totalControls = 0;
  bool win0Complete = false;
  NSString *win0Rev = @"";
  for (NSUInteger i = 0; i < outWins.count; i++) {
    NSDictionary *w = outWins[i];
    totalControls += (int)[(NSArray *)w[@"controls"] count];
    NSDictionary *va = w[@"_visualAudit"];
    if (va != nil) {
      totalCues += (int)[(NSArray *)va[@"visualCues"] count];
      if (i == 0) {
        win0Complete = [va[@"enumerationComplete"] boolValue];
        win0Rev = va[@"layoutRevision"] ?: @"";
      }
    }
  }
  return @{
    @"ok": parsed[@"ok"] ?: @NO,
    @"scopeComplete": parsed[@"_visualScopeComplete"] ?: @NO,
    @"windowCount": @(outWins.count),
    @"totalControls": @(totalControls),
    @"totalCues": @(totalCues),
    @"win0Complete": @(win0Complete),
    @"win0Rev": win0Rev,
    @"layoutRevRequests": @(g_layout_rev_requests),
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
    compute_window_layout_digest(101, @"Form", @"file:///tmp/form.draft", @"1:1", CGRectMake(100,100,420,240), &auA, cuesA, masksA, digA, sizeof(digA));

    AssistWindowVisualAudit auB = {.enumeration_complete = true};
    NSMutableArray *cuesB = [NSMutableArray array], *masksB = [NSMutableArray array];
    audit_window_visual_layout_only((__bridge CFTypeRef)winB, 0, 400, 1, 0, cuesB, masksB, &auB);
    int reauditValueRequests = g_value_requests;
    char digB[65] = {0};
    compute_window_layout_digest(101, @"Form", @"file:///tmp/form.draft", @"1:1", CGRectMake(100,100,420,240), &auB, cuesB, masksB, digB, sizeof(digB));

    /* Prove layoutDigest binds layoutRevision even when child geometry is identical! */
    char digRevB[65] = {0};
    compute_window_layout_digest(101, @"Form", @"file:///tmp/form.draft", @"1:2", CGRectMake(100,100,420,240), &auA, cuesA, masksA, digRevB, sizeof(digRevB));

    /* Mask2 Item #3 deadline probe (extra.log-style): clock crosses deadline on first role read -> 0 later AX calls! */
    g_fake_now_ns = 1ULL;
    g_active_probe_deadline = 2ULL;
    g_clock_bump_after_role = 5ULL;
    g_calls_after_deadline = 0;
    AssistWindowVisualAudit auDl = {.enumeration_complete = true};
    NSMutableArray *cuesDl = [NSMutableArray array], *masksDl = [NSMutableArray array];
    audit_window_visual_layout_only(
      (__bridge CFTypeRef)@{@"role": @"AXImage", @"id": @"fixture-static-visual-cue", @"sub": @""},
      0, 400, 1, 2ULL, cuesDl, masksDl, &auDl
    );
    int auditCallsAfterDeadline = g_calls_after_deadline;
    bool auditDeadlineComplete = auDl.enumeration_complete;

    g_fake_now_ns = 1ULL;
    g_active_probe_deadline = 2ULL;
    g_clock_bump_after_role = 5ULL;
    g_calls_after_deadline = 0;
    AssistWindowVisualAudit colDl = {.enumeration_complete = true};
    uint64_t secDl = 0;
    NSMutableArray *cDl = [NSMutableArray array], *mDl = [NSMutableArray array], *vcDl = [NSMutableArray array], *vmDl = [NSMutableArray array];
    collect_controls_recursive(
      (__bridge CFTypeRef)@{@"role": @"AXTextField", @"id": @"fixture-field", @"value": @"abc", @"cas": @YES},
      NULL, 0, 0, 0, 0, @"", @"", 0, 400, true, true, 2ULL, NULL, NULL, 0,
      cDl, mDl, vcDl, vmDl, &colDl, &secDl
    );
    int collectCallsAfterDeadline = g_calls_after_deadline;
    bool collectDeadlineComplete = colDl.enumeration_complete;

    /* Mask2 Item #2 & #4: REAL assist_collect_app_controls_scoped_visual_json multi-window scenarios! */
    NSDictionary *goodWin0 = @{
      @"role": @"AXWindow", @"sub": @"AXStandardWindow", @"minimized": @NO,
      @"doc": @"file:///private/tmp/octopus-fixture/form.draft", @"title": @"Form", @"cgId": @101,
      @"AXOctopusLayoutRevision": @"1:1",
      @"frame": @{@"x": @100, @"y": @100, @"w": @420, @"h": @240},
      @"kids": @[
        @{@"role": @"AXTextField", @"id": @"fixture-field", @"value": @"ok", @"cas": @YES, @"frame": @{@"x": @120, @"y": @140, @"w": @100, @"h": @24}},
        @{@"role": @"AXImage", @"id": @"fixture-static-visual-cue", @"frame": @{@"x": @260, @"y": @160, @"w": @120, @"h": @60}},
      ],
    };
    NSDictionary *goodWin1 = @{
      @"role": @"AXWindow", @"sub": @"AXStandardWindow", @"minimized": @NO,
      @"doc": @"file:///private/tmp/octopus-fixture/notes.draft", @"title": @"Notes", @"cgId": @102,
      @"AXOctopusLayoutRevision": @"2:1",
      @"frame": @{@"x": @560, @"y": @100, @"w": @420, @"h": @240},
      @"kids": @[
        @{@"role": @"AXTextField", @"id": @"fixture-field", @"value": @"note", @"cas": @YES, @"frame": @{@"x": @580, @"y": @140, @"w": @100, @"h": @24}},
      ],
    };
    NSDictionary *dupWin1 = @{
      @"role": @"AXWindow", @"sub": @"AXStandardWindow", @"minimized": @NO,
      @"doc": @"file:///private/tmp/octopus-fixture/notes.draft", @"title": @"Notes", @"cgId": @102,
      @"AXOctopusLayoutRevision": @"2:1",
      @"frame": @{@"x": @560, @"y": @100, @"w": @420, @"h": @240},
      @"kids": @[
        @{@"role": @"AXImage", @"id": @"fixture-static-visual-cue", @"frame": @{@"x": @700, @"y": @160, @"w": @120, @"h": @60}},
      ],
    };
    NSDictionary *failedChildWin1 = @{
      @"role": @"AXWindow", @"sub": @"AXStandardWindow", @"minimized": @NO,
      @"doc": @"file:///private/tmp/octopus-fixture/notes.draft", @"title": @"Notes", @"cgId": @102,
      @"AXOctopusLayoutRevision": @"2:1",
      @"frame": @{@"x": @560, @"y": @100, @"w": @420, @"h": @240},
      @"kids": @[
        @{@"role": @"AXTextField", @"id": @"fixture-field", @"fail": @"sub"},
      ],
    };
    NSDictionary *failedFrameWin1 = @{
      @"role": @"AXWindow", @"sub": @"AXStandardWindow", @"minimized": @NO,
      @"doc": @"file:///private/tmp/octopus-fixture/notes.draft", @"title": @"Notes", @"cgId": @102,
      @"AXOctopusLayoutRevision": @"2:1", @"fail": @"frame",
    };
    NSDictionary *failedDocWin1 = @{
      @"role": @"AXWindow", @"sub": @"AXStandardWindow", @"minimized": @NO,
      @"fail": @"doc", @"title": @"Unknown", @"cgId": @102,
    };
    NSDictionary *failedSubWin1 = @{
      @"role": @"AXWindow", @"fail": @"sub", @"minimized": @NO,
      @"doc": @"file:///private/tmp/octopus-fixture/notes.draft", @"title": @"Unknown", @"cgId": @102,
    };
    NSDictionary *failedMinWin1 = @{
      @"role": @"AXWindow", @"sub": @"AXStandardWindow", @"fail": @"minimized",
      @"doc": @"file:///private/tmp/octopus-fixture/notes.draft", @"title": @"Unknown", @"cgId": @102,
    };
    NSDictionary *excludedDialog = @{@"role": @"AXWindow", @"sub": @"AXDialog", @"doc": @"file:///private/tmp/octopus-fixture/notes.draft"};
    NSDictionary *excludedMin = @{@"role": @"AXWindow", @"sub": @"AXStandardWindow", @"minimized": @YES, @"doc": @"file:///private/tmp/octopus-fixture/notes.draft"};
    NSDictionary *excludedOutOfScope = @{@"role": @"AXWindow", @"sub": @"AXStandardWindow", @"minimized": @NO, @"doc": @"file:///private/tmp/other/secret.txt"};

    NSMutableDictionary *missingRevWin0 = [goodWin0 mutableCopy];
    [missingRevWin0 removeObjectForKey:@"AXOctopusLayoutRevision"];
    NSMutableDictionary *malformedRevWin0 = [goodWin0 mutableCopy];
    malformedRevWin0[@"AXOctopusLayoutRevision"] = @"01:1";
    NSMutableDictionary *mutatedRevWin0 = [goodWin0 mutableCopy];
    mutatedRevWin0[@"AXOctopusLayoutRevision"] = [NSMutableArray arrayWithObjects:@"1:1", @"1:2", nil];

    NSDictionary *mwPlain = runMultiWindowCollect(@[goodWin0, goodWin1], true);
    NSDictionary *mwDuplicate = runMultiWindowCollect(@[goodWin0, dupWin1], true);
    NSDictionary *mwFailedChild = runMultiWindowCollect(@[goodWin0, failedChildWin1], true);
    NSDictionary *mwFailedFrame = runMultiWindowCollect(@[goodWin0, failedFrameWin1], true);
    NSDictionary *mwFailedDoc = runMultiWindowCollect(@[goodWin0, failedDocWin1], true);
    NSDictionary *mwFailedSub = runMultiWindowCollect(@[goodWin0, failedSubWin1], true);
    NSDictionary *mwFailedMin = runMultiWindowCollect(@[goodWin0, failedMinWin1], true);
    NSDictionary *mwConfirmedExcl = runMultiWindowCollect(@[goodWin0, excludedDialog, excludedMin, excludedOutOfScope], true);
    NSDictionary *mwMissingRev = runMultiWindowCollect(@[missingRevWin0], true);
    NSDictionary *mwMalformedRev = runMultiWindowCollect(@[malformedRevWin0], true);
    NSDictionary *mwMutatedRev = runMultiWindowCollect(@[mutatedRevWin0], true);
    NSDictionary *mwTextOnlyNoRev = runMultiWindowCollect(@[missingRevWin0], false);

    NSDictionary *out = @{
      @"secure": tSecure,
      @"secureSubFailed": tSecureSubFailed,
      @"secureIdFailed": tSecureIdFailed,
      @"ordinary": tOrdinary,
      @"cueVisual": tCueVisual,
      @"cueTextOnly": tCueTextOnly,
      @"cueSubFailed": tCueSubFailed,
      @"otherImg": tOtherImg,
      @"reauditValueRequests": @(reauditValueRequests),
      @"layoutDigestChanged": @((bool)(strcmp(digA, digB) != 0 && digA[0] != '\\0' && digB[0] != '\\0')),
      @"layoutDigestBindsRevision": @((bool)(strcmp(digA, digRevB) != 0 && digRevB[0] != '\\0')),
      @"auditCallsAfterDeadline": @(auditCallsAfterDeadline),
      @"auditDeadlineComplete": @(auditDeadlineComplete),
      @"collectCallsAfterDeadline": @(collectCallsAfterDeadline),
      @"collectDeadlineComplete": @(collectDeadlineComplete),
      @"mwPlain": mwPlain,
      @"mwDuplicate": mwDuplicate,
      @"mwFailedChild": mwFailedChild,
      @"mwFailedFrame": mwFailedFrame,
      @"mwFailedDoc": mwFailedDoc,
      @"mwFailedSub": mwFailedSub,
      @"mwFailedMin": mwFailedMin,
      @"mwConfirmedExcl": mwConfirmedExcl,
      @"mwMissingRev": mwMissingRev,
      @"mwMalformedRev": mwMalformedRev,
      @"mwMutatedRev": mwMutatedRev,
      @"mwTextOnlyNoRev": mwTextOnlyNoRev,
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
      layoutDigestBindsRevision: true,
      auditCallsAfterDeadline: 0,
      auditDeadlineComplete: false,
      collectCallsAfterDeadline: 0,
      collectDeadlineComplete: false,
      mwPlain: { ok: true, scopeComplete: true, windowCount: 2, totalControls: 2, totalCues: 1, win0Complete: true, win0Rev: '1:1', layoutRevRequests: 4 },
      mwDuplicate: { ok: true, scopeComplete: true, windowCount: 2, totalControls: 1, totalCues: 2, win0Complete: true, win0Rev: '1:1', layoutRevRequests: 4 },
      mwFailedChild: { ok: true, scopeComplete: false, windowCount: 2, totalControls: 1, totalCues: 1, win0Complete: true, win0Rev: '1:1', layoutRevRequests: 4 },
      mwFailedFrame: { ok: true, scopeComplete: false, windowCount: 1, totalControls: 1, totalCues: 1, win0Complete: true, win0Rev: '1:1', layoutRevRequests: 2 },
      mwFailedDoc: { ok: true, scopeComplete: false, windowCount: 1, totalControls: 1, totalCues: 1, win0Complete: true, win0Rev: '1:1', layoutRevRequests: 2 },
      mwFailedSub: { ok: true, scopeComplete: false, windowCount: 1, totalControls: 1, totalCues: 1, win0Complete: true, win0Rev: '1:1', layoutRevRequests: 2 },
      mwFailedMin: { ok: true, scopeComplete: false, windowCount: 1, totalControls: 1, totalCues: 1, win0Complete: true, win0Rev: '1:1', layoutRevRequests: 2 },
      mwConfirmedExcl: { ok: true, scopeComplete: true, windowCount: 1, totalControls: 1, totalCues: 1, win0Complete: true, win0Rev: '1:1', layoutRevRequests: 2 },
      mwMissingRev: { ok: true, scopeComplete: false, windowCount: 1, totalControls: 1, totalCues: 1, win0Complete: false, win0Rev: '', layoutRevRequests: 2 },
      mwMalformedRev: { ok: true, scopeComplete: false, windowCount: 1, totalControls: 1, totalCues: 1, win0Complete: false, win0Rev: '', layoutRevRequests: 2 },
      mwMutatedRev: { ok: true, scopeComplete: false, windowCount: 1, totalControls: 1, totalCues: 1, win0Complete: false, win0Rev: '', layoutRevRequests: 2 },
      mwTextOnlyNoRev: { ok: true, scopeComplete: false, windowCount: 1, totalControls: 1, totalCues: 0, win0Complete: false, win0Rev: '', layoutRevRequests: 0 },
    })
  }, 60_000)
})
