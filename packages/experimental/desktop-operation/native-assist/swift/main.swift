import AppKit
import CryptoKit
import Foundation
import Security

private let FRAME_TYPE_JSON: UInt16 = 1
private let FRAME_TYPE_HEARTBEAT: UInt16 = 2
private let FRAME_TYPE_SHUTDOWN: UInt16 = 3

struct ManifestFile: Codable {
  let schemaVersion: Int
  let files: [String: String]
}

struct LaunchConfig: Codable {
  let signingMode: String // "internal-adhoc" | "public-developer-id"
  let expectedTeamId: String?
  let nodePath: String
  let workerEntry: String
  let manifestPath: String
  let localesDir: String
  let locale: String
  let canonicalLockPath: String
  let leaseFd: Int32
  let sentinelWriteFd: Int32?
  let tokenFd: Int32?
  let legacyLockFds: [Int32]?
  let handshakeTimeoutMs: Int32
  let heartbeatMs: Int32
  let heartbeatMissLimit: Int32
  let shutdownGraceMs: Int32
  let axMessagingTimeoutMs: Int32
  let readbackTimeoutMs: Int32
  let inputQuietMs: Int32
  let maxObservationNodes: Int32
  let targetPid: Int32
  let mode: String // "guide" | "edit"
  let taskText: String
  let appName: String
  let imagePolicy: String // "masked" | "text-only"
  let providerId: String
  let modelId: String
  let endpointUrl: String
  let adapterId: String
  let credentialRef: String
  let routeDigest: String
  let isLoopbackHttp: Bool
  let workerEnvExtra: [String: String]?
  /// Controlled fixture test hook: explicit input attribution tuple supplied by test driver for native Start verification.
  let testConfirmAttribution: TestAttribution?
  /// Optional override to verify supervisor/Companion/Tauri ancestry strictly (default true in packaged .app).
  let verifyAncestry: Bool?
}

struct TestAttribution: Codable {
  let f41: Int64
  let f87: Int64
  let f42: Int64
  let f45: Int64
  let isAxWithoutCgEvent: Bool
  let controlKind: String
  let forceTextOnly: Bool?
}

func parseSigningMode(_ raw: String) -> AssistSigningMode {
  if raw == "public-developer-id" { return ASSIST_SIGNING_PUBLIC_DEVELOPER_ID }
  if raw == "upstream-node" { return ASSIST_SIGNING_UPSTREAM_NODE }
  return ASSIST_SIGNING_INTERNAL_ADHOC
}

func cStringFromTuple<T>(_ tuple: T) -> String {
  var copy = tuple
  return withUnsafePointer(to: &copy) { ptr in
    ptr.withMemoryRebound(to: CChar.self, capacity: MemoryLayout<T>.size) { cstr in
      String(cString: cstr)
    }
  }
}

func sha256File(_ url: URL) throws -> String {
  let data = try Data(contentsOf: url)
  return SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
}

func verifyManifest(manifestPath: String, baseDir: URL) -> (ok: Bool, error: String?, manifest: ManifestFile?) {
  let manifestURL = URL(fileURLWithPath: manifestPath)
  guard let data = try? Data(contentsOf: manifestURL),
        let manifest = try? JSONDecoder().decode(ManifestFile.self, from: data)
  else {
    return (false, "unable to read or decode sealed manifest at \(manifestPath)", nil)
  }
  guard manifest.schemaVersion == 1, !manifest.files.isEmpty else {
    return (false, "invalid manifest schemaVersion or empty file list", nil)
  }
  for (relPath, expectedHex) in manifest.files {
    let fileURL = baseDir.appendingPathComponent(relPath)
    guard let actualHex = try? sha256File(fileURL) else {
      return (false, "manifest entry missing on disk: \(relPath)", nil)
    }
    if actualHex != expectedHex {
      return (false, "manifest SHA-256 mismatch for \(relPath)", nil)
    }
  }
  return (true, nil, manifest)
}

func verifySelfAndAncestry(signingMode: AssistSigningMode, expectedTeamId: String?, requireTauriAncestry: Bool) -> [String: Any] {
  let myPid = getpid()
  var myInfo = AssistProcessInfo()
  let gotMyInfo = assist_get_process_info(myPid, &myInfo)
  let myPath = gotMyInfo ? cStringFromTuple(myInfo.path) : ""

  var myCs = AssistCodeSignInfo()
  let selfCsOk = assist_verify_codesign_pid(myPid, signingMode, expectedTeamId, &myCs)

  var parentInfo = AssistProcessInfo()
  let gotParent = gotMyInfo && myInfo.ppid > 1 && assist_get_process_info(myInfo.ppid, &parentInfo)
  let parentPath = gotParent ? cStringFromTuple(parentInfo.path) : ""

  var parentCs = AssistCodeSignInfo()
  let nodeSignMode: AssistSigningMode = (signingMode == ASSIST_SIGNING_PUBLIC_DEVELOPER_ID)
    ? ASSIST_SIGNING_PUBLIC_DEVELOPER_ID
    : ASSIST_SIGNING_UPSTREAM_NODE
  let parentCsOk = gotParent && assist_verify_codesign_pid(myInfo.ppid, nodeSignMode, expectedTeamId, &parentCs)

  var tauriFound = false
  var companionFound = false
  var curPid = gotParent ? parentInfo.ppid : -1
  var depth = 0
  while curPid > 1 && depth < 8 {
    var anc = AssistProcessInfo()
    if !assist_get_process_info(curPid, &anc) { break }
    let ancPath = cStringFromTuple(anc.path)
    if ancPath.hasSuffix("/Contents/Resources/resources/node") {
      companionFound = true
    }
    if ancPath.hasSuffix("/Contents/MacOS/dsh-desktop") {
      var tauriCs = AssistCodeSignInfo()
      if assist_verify_codesign_pid(curPid, signingMode, expectedTeamId, &tauriCs) {
        tauriFound = true
      }
      break
    }
    curPid = anc.ppid
    depth += 1
  }

  let ancestryOk = !requireTauriAncestry || (parentPath.hasSuffix("/Contents/Resources/resources/node") && parentCsOk && companionFound && tauriFound)
  return [
    "ok": selfCsOk && ancestryOk,
    "selfPid": myPid,
    "selfPath": myPath,
    "selfCodeSignOk": selfCsOk,
    "selfIdentifier": cStringFromTuple(myCs.identifier),
    "selfTeamId": cStringFromTuple(myCs.team_id),
    "selfCdHash": cStringFromTuple(myCs.cdhash_hex),
    "selfIsAdhoc": myCs.is_adhoc,
    "selfHardenedRuntime": myCs.has_hardened_runtime,
    "selfHasTimestamp": myCs.has_timestamp,
    "selfError": cStringFromTuple(myCs.error),
    "parentPid": gotParent ? parentInfo.pid : -1,
    "parentPath": parentPath,
    "parentCodeSignOk": parentCsOk,
    "companionFound": companionFound,
    "tauriFound": tauriFound,
    "ancestryOk": ancestryOk,
  ]
}

func emitJSON(_ obj: Any) {
  if let data = try? JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys]),
     let text = String(data: data, encoding: .utf8)
  {
    print(text)
    fflush(stdout)
  }
}

func runProbe(filterPid: Int32) {
  MacOSCompat.logStartupSummary()
  var perms = AssistPermissions()
  assist_check_permissions(&perms)

  var windowsObj: Any = []
  if let cjson = assist_list_windows_json(filterPid) {
    let str = String(cString: cjson)
    assist_free_buffer(cjson)
    if let data = str.data(using: .utf8),
       let parsed = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
       let wins = parsed["windows"]
    {
      windowsObj = wins
    }
  }

  let strat = MacOSCompat.currentStrategy()
  emitJSON([
    "ok": true,
    "permissions": [
      "accessibility": perms.accessibility,
      "screenRecording": perms.screen_recording,
      "inputMonitoring": perms.input_monitoring,
    ],
    "macosCompat": [
      "osMajor": strat.osMajor,
      "osMinor": strat.osMinor,
      "arch": strat.arch,
      "captureStrategy": strat.captureStrategy,
      "imageAssistSupportedByOS": strat.imageAssistSupportedByOS,
    ],
    "windows": windowsObj,
  ])
}

func runSelfTestCaptureMask() {
  MacOSCompat.logStartupSummary()
  let maskRes = CaptureMask.runSelfTestMaskAlignment()
  let fitPlacement = DrawGeometry.placeHighlight(
    windowBounds: CGRect(x: 0, y: 0, width: 420, height: 280),
    targetRect: CGRect(x: 120, y: 120, width: 160, height: 26),
    labelSize: CGSize(width: 110, height: 24)
  )
  let tightPlacement = DrawGeometry.placeHighlight(
    windowBounds: CGRect(x: 0, y: 0, width: 90, height: 50),
    targetRect: CGRect(x: 10, y: 10, width: 70, height: 30),
    labelSize: CGSize(width: 140, height: 36)
  )
  emitJSON([
    "ok": maskRes.ok && fitPlacement.fits && !fitPlacement.fallbackToText && !tightPlacement.fits && tightPlacement.fallbackToText,
    "maskAlignment": [
      "ok": maskRes.ok,
      "maskedCount": maskRes.maskedCount,
      "exposedPatternPixels": maskRes.exposedPatternPixels,
      "outputBytes": maskRes.outputBytes,
      "error": maskRes.error ?? "",
    ],
    "geometry": [
      "normalFits": fitPlacement.fits,
      "normalFallback": fitPlacement.fallbackToText,
      "tightFits": tightPlacement.fits,
      "tightFallback": tightPlacement.fallbackToText,
    ],
  ])
}

func runRecoveryCheck(args: [String]) {
  var pid: Int32 = 0
  var controlId = ""
  var controlTitle = ""
  var windowIndex: Int32 = 0
  var axTimeout: Int32 = 1000
  var lockPath = ""
  var leaseFd: Int32 = -1

  var i = 0
  while i < args.count {
    switch args[i] {
    case "--pid": i += 1; if i < args.count { pid = Int32(args[i]) ?? 0 }
    case "--control-id": i += 1; if i < args.count { controlId = args[i] }
    case "--control-title": i += 1; if i < args.count { controlTitle = args[i] }
    case "--window-index": i += 1; if i < args.count { windowIndex = Int32(args[i]) ?? 0 }
    case "--ax-timeout-ms": i += 1; if i < args.count { axTimeout = Int32(args[i]) ?? 1000 }
    case "--lock-path": i += 1; if i < args.count { lockPath = args[i] }
    case "--lease-fd": i += 1; if i < args.count { leaseFd = Int32(args[i]) ?? -1 }
    default: break
    }
    i += 1
  }

  if !lockPath.isEmpty || leaseFd >= 0 {
    var errBuf = [CChar](repeating: 0, count: 256)
    if !assist_verify_lock_fd(leaseFd, lockPath, &errBuf, errBuf.count) {
      emitJSON(["ok": false, "error": String(cString: errBuf)])
      exit(1)
    }
  }

  var isEmpty = false
  var shaBuf = [CChar](repeating: 0, count: 65)
  var detailBuf = [CChar](repeating: 0, count: 256)
  let ok = assist_recovery_read_field(
    pid, controlId, controlTitle, windowIndex, axTimeout,
    &isEmpty, &shaBuf, shaBuf.count, &detailBuf, detailBuf.count
  )
  emitJSON([
    "ok": ok,
    "isEmpty": isEmpty,
    "valueSha256": String(cString: shaBuf),
    "detail": String(cString: detailBuf),
  ])
  exit(ok ? 0 : 1)
}

func makeCStringArray(_ strings: [String]) -> [UnsafeMutablePointer<CChar>?] {
  var arr: [UnsafeMutablePointer<CChar>?] = strings.map { strdup($0) }
  arr.append(nil)
  return arr
}

func freeCStringArray(_ arr: [UnsafeMutablePointer<CChar>?]) {
  for ptr in arr where ptr != nil { free(ptr) }
}

func parseControlKind(_ name: String) -> AssistControlKind {
  switch name {
  case "stop": return ASSIST_CONTROL_STOP
  case "bar_close": return ASSIST_CONTROL_BAR_CLOSE
  case "emergency_shortcut": return ASSIST_CONTROL_EMERGENCY_SHORTCUT
  case "takeover": return ASSIST_CONTROL_TAKEOVER
  case "start": return ASSIST_CONTROL_START
  case "resume": return ASSIST_CONTROL_RESUME
  case "next": return ASSIST_CONTROL_NEXT
  case "disambiguate": return ASSIST_CONTROL_DISAMBIGUATE
  case "recovery": return ASSIST_CONTROL_RECOVERY
  default: return ASSIST_CONTROL_NONE
  }
}

func terminateWorkerChecked(
  workerPid: Int32,
  expectedStartSec: UInt64,
  expectedStartUsec: UInt64,
  expectedPath: String,
  graceMs: Int32
) {
  var info = AssistProcessInfo()
  guard assist_get_process_info(workerPid, &info),
        info.start_sec == expectedStartSec,
        info.start_usec == expectedStartUsec,
        cStringFromTuple(info.path) == expectedPath
  else {
    return
  }
  kill(workerPid, SIGTERM)

  let deadline = assist_monotonic_ns() + UInt64(max(100, graceMs)) * 1_000_000
  var status: Int32 = 0
  while assist_monotonic_ns() < deadline {
    let w = waitpid(workerPid, &status, WNOHANG)
    if w == workerPid || (w == -1 && errno == ECHILD) {
      return
    }
    usleep(10_000)
  }

  /* Re-verify fresh identity immediately before SIGKILL to prevent PID reuse signalling. */
  var fresh = AssistProcessInfo()
  if assist_get_process_info(workerPid, &fresh),
     fresh.start_sec == expectedStartSec,
     fresh.start_usec == expectedStartUsec,
     cStringFromTuple(fresh.path) == expectedPath
  {
    kill(workerPid, SIGKILL)
    _ = waitpid(workerPid, &status, 0)
  }
}

func runServe(configPath: String) {
  MacOSCompat.logStartupSummary()

  let configData: Data
  if configPath == "-" {
    configData = FileHandle.standardInput.readDataToEndOfFile()
  } else {
    guard let d = try? Data(contentsOf: URL(fileURLWithPath: configPath)) else {
      emitJSON(["ok": false, "phase": "config", "error": "unable to read launch config"])
      exit(1)
    }
    configData = d
  }

  guard let cfg = try? JSONDecoder().decode(LaunchConfig.self, from: configData) else {
    emitJSON(["ok": false, "phase": "config", "error": "invalid launch config JSON"])
    exit(1)
  }

  /* 1. Verify canonical lock FD before accepting authority. */
  var errBuf = [CChar](repeating: 0, count: 512)
  if !assist_verify_lock_fd(cfg.leaseFd, cfg.canonicalLockPath, &errBuf, errBuf.count) {
    emitJSON(["ok": false, "phase": "lock", "error": String(cString: errBuf)])
    exit(2)
  }

  /* 2. Verify self signature & optional Tauri ancestry. */
  let signingMode = parseSigningMode(cfg.signingMode)
  let seal = verifySelfAndAncestry(
    signingMode: signingMode,
    expectedTeamId: cfg.expectedTeamId,
    requireTauriAncestry: cfg.verifyAncestry ?? true
  )
  guard (seal["ok"] as? Bool) == true else {
    emitJSON(["ok": false, "phase": "seal", "seal": seal])
    exit(3)
  }

  /* 3. Verify sealed manifest SHA-256 digests and load sealed i18n dictionary. */
  let manifestBase = URL(fileURLWithPath: cfg.manifestPath).deletingLastPathComponent()
  let manifestCheck = verifyManifest(manifestPath: cfg.manifestPath, baseDir: manifestBase)
  guard manifestCheck.ok, let manifest = manifestCheck.manifest else {
    emitJSON(["ok": false, "phase": "manifest", "error": manifestCheck.error ?? "manifest verification failed"])
    exit(4)
  }

  let localeRelKey = "locales/\(cfg.locale).json"
  let expectedLocaleSha = manifest.files[localeRelKey]
  guard let i18n = try? SealedI18n(
    localeRaw: cfg.locale,
    localesDirectory: URL(fileURLWithPath: cfg.localesDir),
    expectedSha256: expectedLocaleSha
  ) else {
    emitJSON(["ok": false, "phase": "i18n", "error": "failed to load verified sealed i18n dictionary for \(cfg.locale)"])
    exit(5)
  }

  /* 4. Native Start confirmation gate (rejects synthetic/unattributed/AX-without-CGEvent starts). */
  var effectiveImagePolicy = cfg.imagePolicy
  if let testAttr = cfg.testConfirmAttribution {
    let decision = assist_classify_input_event(
      1, // kCGEventLeftMouseDown
      testAttr.f41,
      testAttr.f87,
      testAttr.f42,
      testAttr.f45,
      testAttr.isAxWithoutCgEvent,
      nil,
      parseControlKind(testAttr.controlKind),
      cfg.targetPid,
      -1,
      -1
    )
    if decision != ASSIST_INPUT_GRANT_ACCEPTED {
      emitJSON([
        "ok": false,
        "phase": "confirm",
        "error": "native Start rejected unverified or synthetic input attribution",
        "decision": decision.rawValue,
        "confirmTitle": i18n.text("confirm.title"),
      ])
      exit(6)
    }
    if testAttr.forceTextOnly == true {
      effectiveImagePolicy = "text-only"
    }
  }

  /* 5. Create private socketpair + one-time secret pipe and spawn worker in helper PGID. */
  var helperSock: Int32 = -1
  var workerSock: Int32 = -1
  var secretReadFd: Int32 = -1
  var secretWriteFd: Int32 = -1
  guard assist_create_worker_channel(&helperSock, &workerSock, &secretReadFd, &secretWriteFd) else {
    emitJSON(["ok": false, "phase": "channel", "error": "failed to create socketpair/pipe"])
    exit(7)
  }

  var inheritedFds: [Int32] = [workerSock, secretReadFd, cfg.leaseFd]
  if let sfd = cfg.sentinelWriteFd, sfd >= 0 { inheritedFds.append(sfd) }
  if let tfd = cfg.tokenFd, tfd >= 0 { inheritedFds.append(tfd) }
  if let legacy = cfg.legacyLockFds { inheritedFds.append(contentsOf: legacy.filter { $0 >= 0 }) }

  /* Minimal sanitized environment: explicitly omit NODE_OPTIONS, NODE_PATH, DYLD_*, DEEPSEEK_BASE_URL. */
  var envList: [String] = [
    "PATH=/usr/bin:/bin:/usr/sbin:/sbin",
    "OCTOPUS_ASSIST_SOCKET_FD=\(workerSock)",
    "OCTOPUS_ASSIST_SECRET_FD=\(secretReadFd)",
    "OCTOPUS_ASSIST_LEASE_FD=\(cfg.leaseFd)",
    "OCTOPUS_ASSIST_LOCK_PATH=\(cfg.canonicalLockPath)",
    "OCTOPUS_ASSIST_SIGNING_MODE=\(cfg.signingMode)",
  ]
  if let extra = cfg.workerEnvExtra {
    let blockedPrefixes = ["NODE_OPTIONS", "NODE_PATH", "DYLD_", "DEEPSEEK_BASE_URL", "DEEPSEEK_API_KEY"]
    for (k, v) in extra.sorted(by: { $0.key < $1.key }) {
      if blockedPrefixes.contains(where: { k == $0 || k.hasPrefix($0) }) { continue }
      envList.append("\(k)=\(v)")
    }
  }

  let argvList = [cfg.nodePath, cfg.workerEntry]
  let cArgv = makeCStringArray(argvList)
  let cEnvp = makeCStringArray(envList)
  var workerPid: Int32 = -1
  let helperPgid = getpgrp()

  let spawned = inheritedFds.withUnsafeBufferPointer { buf in
    assist_spawn_worker(
      cfg.nodePath,
      cArgv,
      cEnvp,
      buf.baseAddress,
      buf.count,
      helperPgid,
      &workerPid,
      &errBuf,
      errBuf.count
    )
  }
  freeCStringArray(cArgv)
  freeCStringArray(cEnvp)

  /* Close helper's copies of worker ends IMMEDIATELY after spawn. */
  close(workerSock)
  close(secretReadFd)

  guard spawned, workerPid > 0 else {
    close(helperSock)
    close(secretWriteFd)
    emitJSON(["ok": false, "phase": "spawn", "error": String(cString: errBuf)])
    exit(8)
  }

  var workerInfo = AssistProcessInfo()
  guard assist_get_process_info(workerPid, &workerInfo) else {
    close(helperSock)
    close(secretWriteFd)
    kill(workerPid, SIGKILL)
    emitJSON(["ok": false, "phase": "worker-info", "error": "failed to read spawned worker proc info"])
    exit(9)
  }

  /* 6. Read READY frame BEFORE checking peer identity (LOCAL_PEERPID + LOCAL_PEERTOKEN + SecCode). */
  let workerSignMode: AssistSigningMode = (signingMode == ASSIST_SIGNING_PUBLIC_DEVELOPER_ID)
    ? ASSIST_SIGNING_PUBLIC_DEVELOPER_ID
    : ASSIST_SIGNING_UPSTREAM_NODE
  var negotiatedVer: UInt32 = 0
  var readySeq: UInt64 = 0
  let handshakeOk = assist_read_ready_and_verify_peer(
    helperSock,
    workerPid,
    workerInfo.start_sec,
    workerInfo.start_usec,
    helperPgid,
    cfg.nodePath,
    workerSignMode,
    cfg.expectedTeamId,
    cfg.handshakeTimeoutMs,
    &negotiatedVer,
    &readySeq,
    &errBuf,
    errBuf.count
  )

  guard handshakeOk else {
    close(secretWriteFd)
    close(helperSock)
    terminateWorkerChecked(
      workerPid: workerPid,
      expectedStartSec: workerInfo.start_sec,
      expectedStartUsec: workerInfo.start_usec,
      expectedPath: cfg.nodePath,
      graceMs: cfg.shutdownGraceMs
    )
    emitJSON(["ok": false, "phase": "handshake", "error": String(cString: errBuf)])
    exit(10)
  }

  /* 7. Only after verified peer check, write one-time 32-byte secret to pipe and close writer. */
  var secretBytes = [UInt8](repeating: 0, count: 32)
  let rngRc = SecRandomCopyBytes(kSecRandomDefault, secretBytes.count, &secretBytes)
  guard rngRc == errSecSuccess else {
    close(secretWriteFd)
    close(helperSock)
    terminateWorkerChecked(
      workerPid: workerPid,
      expectedStartSec: workerInfo.start_sec,
      expectedStartUsec: workerInfo.start_usec,
      expectedPath: cfg.nodePath,
      graceMs: cfg.shutdownGraceMs
    )
    emitJSON(["ok": false, "phase": "secret", "error": "CSPRNG failure"])
    exit(11)
  }

  let secretHex = secretBytes.map { String(format: "%02x", $0) }.joined()
  let secretSent = secretBytes.withUnsafeMutableBufferPointer { buf in
    assist_write_secret_and_close(secretWriteFd, buf.baseAddress, buf.count, &errBuf, errBuf.count)
  }
  guard secretSent else {
    close(helperSock)
    terminateWorkerChecked(
      workerPid: workerPid,
      expectedStartSec: workerInfo.start_sec,
      expectedStartUsec: workerInfo.start_usec,
      expectedPath: cfg.nodePath,
      graceMs: cfg.shutdownGraceMs
    )
    emitJSON(["ok": false, "phase": "secret", "error": String(cString: errBuf)])
    exit(12)
  }

  /* Start input observer for target PID (best-effort in guide mode, required for edit mode). */
  let tapStarted = assist_observer_start(cfg.targetPid, true)

  /* 8. Issue one-use launch ticket over authenticated sequenced channel. */
  let ticketId = UUID().uuidString
  let taskDigest = SHA256.hash(data: Data(cfg.taskText.utf8)).map { String(format: "%02x", $0) }.joined()
  let ticketPayload: [String: Any] = [
    "type": "launch_ticket",
    "ticketId": ticketId,
    "channelAuthDigest": SHA256.hash(data: Data(secretHex.utf8)).map { String(format: "%02x", $0) }.joined(),
    "taskText": cfg.taskText,
    "taskTextDigest": taskDigest,
    "targetPid": cfg.targetPid,
    "appName": cfg.appName,
    "mode": cfg.mode,
    "imagePolicy": effectiveImagePolicy,
    "providerId": cfg.providerId,
    "modelId": cfg.modelId,
    "endpointUrl": cfg.endpointUrl,
    "adapterId": cfg.adapterId,
    "credentialRef": cfg.credentialRef,
    "routeDigest": cfg.routeDigest,
    "observerHealthy": tapStarted,
    "confirmTitle": i18n.text("confirm.title"),
  ]

  var txSeq: UInt64 = 1
  var rxSeq: UInt64 = 2 // READY was seq 1 from worker
  if let ticketBytes = try? JSONSerialization.data(withJSONObject: ticketPayload) {
    let sent = ticketBytes.withUnsafeBytes { ptr in
      assist_send_frame(helperSock, txSeq, FRAME_TYPE_JSON, ptr.bindMemory(to: UInt8.self).baseAddress, UInt32(ticketBytes.count), cfg.handshakeTimeoutMs)
    }
    txSeq += 1
    if !sent {
      assist_observer_stop()
      close(helperSock)
      terminateWorkerChecked(
        workerPid: workerPid,
        expectedStartSec: workerInfo.start_sec,
        expectedStartUsec: workerInfo.start_usec,
        expectedPath: cfg.nodePath,
        graceMs: cfg.shutdownGraceMs
      )
      emitJSON(["ok": false, "phase": "ticket", "error": "failed to send launch ticket"])
      exit(13)
    }
  }

  /* 9. Serve authenticated requests from worker until shutdown or heartbeat timeout. */
  let heartbeatBudgetMs = cfg.heartbeatMs * cfg.heartbeatMissLimit
  var running = true
  while running {
    var frameType: UInt16 = 0
    var payloadPtr: UnsafeMutablePointer<UInt8>? = nil
    var payloadLen: UInt32 = 0
    let got = assist_recv_frame(helperSock, rxSeq, &frameType, &payloadPtr, &payloadLen, heartbeatBudgetMs)
    if !got {
      assist_observer_trigger_ownership_loss()
      break
    }
    rxSeq += 1
    defer { if payloadPtr != nil { assist_free_buffer(payloadPtr) } }

    if frameType == FRAME_TYPE_SHUTDOWN {
      assist_observer_trigger_stop()
      running = false
      break
    }
    if frameType == FRAME_TYPE_HEARTBEAT {
      var snap = AssistObserverSnapshot()
      assist_observer_snapshot(&snap)
      let hbResp: [String: Any] = [
        "type": "heartbeat_ack",
        "revocationSeq": snap.revocation_seq,
        "stopFlag": snap.stop_flag,
        "tapHealthy": snap.tap_healthy,
      ]
      if let d = try? JSONSerialization.data(withJSONObject: hbResp) {
        _ = d.withUnsafeBytes { p in
          assist_send_frame(helperSock, txSeq, FRAME_TYPE_HEARTBEAT, p.bindMemory(to: UInt8.self).baseAddress, UInt32(d.count), cfg.heartbeatMs)
        }
        txSeq += 1
      }
      continue
    }

    guard let rawPtr = payloadPtr,
          let reqObj = try? JSONSerialization.jsonObject(with: Data(bytes: rawPtr, count: Int(payloadLen))) as? [String: Any],
          let op = reqObj["op"] as? String
    else {
      break
    }

    var respObj: [String: Any] = ["ok": false, "error": "unknown_op"]
    switch op {
    case "observe_app":
      var secureReads: UInt64 = 0
      if let cjson = assist_collect_app_controls_json(cfg.targetPid, cfg.axMessagingTimeoutMs, cfg.maxObservationNodes, &secureReads) {
        let s = String(cString: cjson)
        assist_free_buffer(cjson)
        if let d = s.data(using: .utf8), let parsed = try? JSONSerialization.jsonObject(with: d) as? [String: Any] {
          var snap = AssistObserverSnapshot()
          assist_observer_snapshot(&snap)
          respObj = parsed
          respObj["revocationSeq"] = snap.revocation_seq
          respObj["secureReadsAttempted"] = secureReads
        }
      }
    case "propose_edit":
      var snap = AssistObserverSnapshot()
      assist_observer_snapshot(&snap)
      let cid = reqObj["controlIdentifier"] as? String ?? ""
      let ctitle = reqObj["controlTitle"] as? String ?? ""
      let winIdx = Int32(reqObj["windowIndex"] as? Int ?? 0)
      let prevSha = reqObj["expectedPrevSha256"] as? String ?? ""
      let newVal = reqObj["newValue"] as? String ?? ""
      let expectedRev = (reqObj["expectedRevocationSeq"] as? NSNumber)?.uint64Value ?? snap.revocation_seq
      var detailBuf = [CChar](repeating: 0, count: 256)
      let editRes = assist_execute_background_edit(
        cfg.targetPid,
        cid,
        ctitle,
        winIdx,
        prevSha,
        newVal,
        expectedRev,
        cfg.inputQuietMs,
        cfg.axMessagingTimeoutMs,
        cfg.readbackTimeoutMs,
        &detailBuf,
        detailBuf.count
      )
      respObj = [
        "ok": editRes == ASSIST_EDIT_VERIFIED,
        "outcome": editRes.rawValue,
        "detail": String(cString: detailBuf),
      ]
    case "takeover":
      assist_observer_trigger_takeover()
      var snap = AssistObserverSnapshot()
      assist_observer_snapshot(&snap)
      respObj = ["ok": true, "revocationSeq": snap.revocation_seq, "latencyNs": snap.last_revocation_latency_ns]
    case "stop":
      assist_observer_trigger_stop()
      var snap = AssistObserverSnapshot()
      assist_observer_snapshot(&snap)
      respObj = ["ok": true, "revocationSeq": snap.revocation_seq, "latencyNs": snap.last_revocation_latency_ns]
      running = false
    default:
      respObj = ["ok": false, "error": "unsupported op: \(op)"]
    }

    if let d = try? JSONSerialization.data(withJSONObject: respObj) {
      let sent = d.withUnsafeBytes { p in
        assist_send_frame(helperSock, txSeq, FRAME_TYPE_JSON, p.bindMemory(to: UInt8.self).baseAddress, UInt32(d.count), heartbeatBudgetMs)
      }
      txSeq += 1
      if !sent { break }
    }
  }

  assist_observer_stop()
  close(helperSock)
  terminateWorkerChecked(
    workerPid: workerPid,
    expectedStartSec: workerInfo.start_sec,
    expectedStartUsec: workerInfo.start_usec,
    expectedPath: cfg.nodePath,
    graceMs: cfg.shutdownGraceMs
  )
  emitJSON(["ok": true, "phase": "terminated", "workerPid": workerPid])
}

/* Entry point */
let argv = Array(CommandLine.arguments.dropFirst())
if argv.contains("--probe") {
  var filterPid: Int32 = 0
  if let idx = argv.firstIndex(of: "--pid"), idx + 1 < argv.count {
    filterPid = Int32(argv[idx + 1]) ?? 0
  }
  runProbe(filterPid: filterPid)
  exit(0)
}

if argv.contains("--verify-seal") {
  var mode = ASSIST_SIGNING_INTERNAL_ADHOC
  var teamId: String? = nil
  var requireAncestry = false
  var manifestPath: String? = nil
  if let idx = argv.firstIndex(of: "--signing-mode"), idx + 1 < argv.count {
    mode = parseSigningMode(argv[idx + 1])
  }
  if let idx = argv.firstIndex(of: "--team-id"), idx + 1 < argv.count {
    teamId = argv[idx + 1]
  }
  if argv.contains("--require-ancestry") { requireAncestry = true }
  if let idx = argv.firstIndex(of: "--manifest"), idx + 1 < argv.count {
    manifestPath = argv[idx + 1]
  }
  var res = verifySelfAndAncestry(signingMode: mode, expectedTeamId: teamId, requireTauriAncestry: requireAncestry)
  if let mp = manifestPath {
    let base = URL(fileURLWithPath: mp).deletingLastPathComponent()
    let mc = verifyManifest(manifestPath: mp, baseDir: base)
    res["manifestOk"] = mc.ok
    if let err = mc.error { res["manifestError"] = err }
    res["ok"] = ((res["ok"] as? Bool) == true) && mc.ok
  }
  emitJSON(res)
  exit((res["ok"] as? Bool) == true ? 0 : 1)
}

if argv.contains("--self-test-capture-mask") {
  runSelfTestCaptureMask()
  exit(0)
}

if argv.contains("--recovery-check") {
  runRecoveryCheck(args: argv)
}

if let idx = argv.firstIndex(of: "--serve"), idx + 1 < argv.count {
  runServe(configPath: argv[idx + 1])
  exit(0)
}

emitJSON(["ok": false, "error": "usage: octopus-assist-helper [--probe | --verify-seal | --self-test-capture-mask | --recovery-check | --serve <config.json|->]"])
exit(2)
