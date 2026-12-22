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

/// Compact non-activating floating control bar.
struct NativeControlBarView: View {
  let i18n: SealedI18n
  let appName: String
  let mode: String
  let imagePolicy: String
  let progressText: String
  let onPrimary: () -> Void
  let onStop: () -> Void

  var body: some View {
    HStack(spacing: 10) {
      VStack(alignment: .leading, spacing: 2) {
        Text(appName).font(.caption).bold()
        Text(progressText).font(.caption2).foregroundColor(.secondary)
        Text(imagePolicy == "masked" ? i18n.text("bar.maskedImages") : i18n.text("bar.textOnly"))
          .font(.caption2)
          .foregroundColor(.secondary)
      }
      Spacer()
      Button(mode == "edit" ? i18n.text("bar.takeOver") : i18n.text("bar.next"), action: onPrimary)
      Button(i18n.text("bar.stop"), action: onStop)
    }
    .padding(10)
    .frame(minWidth: 360)
  }
}
