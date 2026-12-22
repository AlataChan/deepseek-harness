import AppKit
import SwiftUI

struct ConfirmPayload {
  let taskText: String
  let appName: String
  let mode: String
  let imagePolicy: String
  let providerId: String
  let modelId: String
  let endpointUrl: String
  let adapterId: String
  let credentialRef: String
  let routeDigest: String
  let isLoopbackHttp: Bool
}

/// Native SwiftUI task Start confirmation dialog backed exclusively by sealed `.app` i18n keys.
struct NativeConfirmView: View {
  let i18n: SealedI18n
  let payload: ConfirmPayload
  @State private var showDetails = false
  @State private var forceTextOnly = false
  let onStart: (Bool) -> Void
  let onCancel: () -> Void

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      Text(i18n.text("confirm.title"))
        .font(.headline)

      VStack(alignment: .leading, spacing: 4) {
        Text(i18n.text("confirm.taskLabel")).font(.caption).foregroundColor(.secondary)
        Text(payload.taskText).font(.body)
      }

      VStack(alignment: .leading, spacing: 4) {
        Text(i18n.text("confirm.appLabel")).font(.caption).foregroundColor(.secondary)
        Text(payload.appName).font(.body)
        Text(i18n.text("confirm.scopeMultiWindow")).font(.caption2).foregroundColor(.secondary)
      }

      VStack(alignment: .leading, spacing: 4) {
        Text(i18n.text("confirm.modeLabel")).font(.caption).foregroundColor(.secondary)
        Text(payload.mode == "edit" ? i18n.text("confirm.modeEdit") : i18n.text("confirm.modeGuide"))
        Text(payload.mode == "edit" ? i18n.text("confirm.editPolicyRoutine") : i18n.text("confirm.editPolicyNone"))
          .font(.caption2)
          .foregroundColor(.secondary)
      }

      VStack(alignment: .leading, spacing: 4) {
        Text(i18n.text("confirm.imagePolicyLabel")).font(.caption).foregroundColor(.secondary)
        Text((payload.imagePolicy == "masked" && !forceTextOnly)
          ? i18n.text("confirm.imagePolicyMasked")
          : i18n.text("confirm.imagePolicyTextOnly"))
          .font(.caption)
        if payload.imagePolicy == "masked" {
          Toggle(i18n.text("confirm.textOnlyToggle"), isOn: $forceTextOnly)
        }
      }

      VStack(alignment: .leading, spacing: 4) {
        Text(i18n.text("confirm.routeLabel")).font(.caption).foregroundColor(.secondary)
        Text(payload.providerId + " / " + payload.modelId).font(.caption)
        Text(payload.endpointUrl).font(.caption2).foregroundColor(.secondary)
        Text(i18n.text("confirm.disclosureAnonymousId")).font(.caption2).foregroundColor(.secondary)
        if payload.isLoopbackHttp {
          Text(i18n.text("confirm.loopbackWarning")).font(.caption2).foregroundColor(.orange)
        }
      }

      DisclosureGroup(i18n.text("confirm.detailsToggle"), isExpanded: $showDetails) {
        VStack(alignment: .leading, spacing: 2) {
          Text(i18n.text("confirm.adapterLabel") + ": " + payload.adapterId).font(.caption2)
          Text(i18n.text("confirm.credentialRefLabel") + ": " + payload.credentialRef).font(.caption2)
          Text(i18n.text("confirm.routeDigestLabel") + ": " + payload.routeDigest).font(.caption2)
        }
      }

      HStack {
        Spacer()
        Button(i18n.text("confirm.cancelButton"), action: onCancel)
        Button(i18n.text("confirm.startButton")) {
          onStart(forceTextOnly)
        }
        .keyboardShortcut(.defaultAction)
      }
    }
    .padding(16)
    .frame(width: 460)
  }
}

/// Observable main-actor model backing the native floating control bar so mode-specific labels
/// switch immediately between `Next` / `Take over` and `Resume` upon user takeover or resume.
@MainActor
final class NativeControlBarModel: ObservableObject {
  let i18n: SealedI18n
  let appName: String
  let mode: String
  let imagePolicy: String
  @Published var isPaused: Bool = false
  @Published var isWorkerReady: Bool = false
  @Published var progressText: String

  init(i18n: SealedI18n, appName: String, mode: String, imagePolicy: String, progressText: String) {
    self.i18n = i18n
    self.appName = appName
    self.mode = mode
    self.imagePolicy = imagePolicy
    self.progressText = progressText
  }

  var primaryButtonLabel: String {
    if isPaused {
      return i18n.text("bar.resume")
    }
    return mode == "edit" ? i18n.text("bar.takeOver") : i18n.text("bar.next")
  }

  var isPrimaryEnabled: Bool {
    if isPaused {
      return isWorkerReady
    }
    return mode == "edit" ? true : isWorkerReady
  }

  func markWorkerReady() {
    isWorkerReady = true
  }

  func applyPausedState(_ paused: Bool) {
    isPaused = paused
    if paused {
      progressText = i18n.text("bar.inControl")
    } else {
      progressText = i18n.text(mode == "edit" ? "confirm.modeEdit" : "confirm.modeGuide")
    }
  }
}

/// Compact non-activating floating control bar.
struct NativeControlBarView: View {
  @ObservedObject var model: NativeControlBarModel
  let onPrimary: () -> Void
  let onStop: () -> Void

  var body: some View {
    HStack(spacing: 10) {
      VStack(alignment: .leading, spacing: 2) {
        Text(model.appName).font(.caption).bold()
        Text(model.progressText).font(.caption2).foregroundColor(.secondary)
        Text(model.imagePolicy == "masked" ? model.i18n.text("bar.maskedImages") : model.i18n.text("bar.textOnly"))
          .font(.caption2)
          .foregroundColor(.secondary)
      }
      Spacer()
      Button(model.primaryButtonLabel, action: onPrimary)
        .disabled(!model.isPrimaryEnabled)
      Button(model.i18n.text("bar.stop"), action: onStop)
    }
    .padding(10)
    .frame(minWidth: 360)
  }
}

/// Native SwiftUI modal requiring explicit local human confirmation before one-use post-termination
/// field recovery inspection (plan line 228). Displays ONLY sanitized actionId and static fieldLabel.
struct NativeRecoveryConfirmView: View {
  let i18n: SealedI18n
  let actionId: String
  let fieldLabel: String
  let onConfirm: () -> Void
  let onCancel: () -> Void

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      Text(i18n.text("recovery.title"))
        .font(.headline)
      Text(i18n.text("recovery.subtitle"))
        .font(.caption)
        .foregroundColor(.secondary)

      VStack(alignment: .leading, spacing: 4) {
        Text(i18n.text("recovery.actionIdLabel")).font(.caption).foregroundColor(.secondary)
        Text(actionId).font(.body.monospaced())
      }

      VStack(alignment: .leading, spacing: 4) {
        Text(i18n.text("recovery.fieldLabel")).font(.caption).foregroundColor(.secondary)
        Text(fieldLabel).font(.body)
      }

      HStack {
        Spacer()
        Button(i18n.text("recovery.cancelButton"), action: onCancel)
        Button(i18n.text("recovery.confirmButton"), action: onConfirm)
          .keyboardShortcut(.defaultAction)
      }
    }
    .padding(16)
    .frame(width: 420)
  }
}
