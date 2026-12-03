---
description: "Configure Feishu and DingTalk private-chat connections from desktop Settings."
kind: "package-bundle"
---

# @deepseek-ai/dsh-experimental-desktop-im

English | [中文](README.zh.md)

## Summary

This fork-owned desktop overlay adds Settings → IM integrations. Feishu and DingTalk have separate saved settings and enable choices. The Host reuses the experimental durable ingress and Agent delivery services under the desktop user's permissions. The desktop payload pin includes this overlay; integrations remain off until configured and enabled.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

<a id="use-this-package"></a>
## Use this package

Open Settings → IM integrations to receive private messages and run tasks on this computer while Octopus stays open. First-time local setup defaults to guided pairing for both Feishu (`App ID` / `App Secret`) and DingTalk (`Client ID (AppKey)` / `Client Secret (AppSecret)`): enter app credentials and an optional expected private chat ID, click `Generate pairing code`, send that exact single-use 120-bit code to your bot in a 1-on-1 private chat, verify the detected exact platform IDs (`appId`, `tenantId`, `chatId`, `senderId`), choose your local workspace, provider, and model, and click `Confirm and save binding` (saving OFF until you explicitly click `Enable`). Existing approved bindings show their exact authorized IDs and an explicit `Re-pair` action (requiring explicit `Disable` first while running; blank secret reuse is allowed only for the same saved App ID). `Manual setup / Advanced settings` remains available with exact `aria-describedby` hints (`header.tenant_key` or flattened `tenant_key` distinct from admin console `企业编号`, `message.chat_id`, and `sender.sender_id.open_id` for Feishu; `senderCorpId`, `conversationId`, and `senderId` for DingTalk, never `chatbotCorpId` or `senderStaffId`). Bots served by an organization's resident service belong in the resident Participant Room pairing flow; Feishu delivers each long-connection event to one random connected client per App ID.

Save or confirm settings, optionally run `Test platform connection`, then explicitly enable the channel. Saving manual changes stops that channel and requires an explicit enable. A first-time secret is required; once saved, leaving the secret blank retains the stored value for manual saves and same-app re-pairing. `Test platform connection` verifies app credentials and platform authentication only, without admitting messages or invoking a model; after enabling, send a bot DM to verify the private-message round trip.

Keep the desktop running while connected. Disable closes admission, cancels owned Agent work and awaits disposal. An enabled choice restores on relaunch; failed startup remains visible as an error. Pairing challenges stay strictly in memory with a configurable `pairingTimeoutMs` lifetime and close their transient socket on match, expiry, cancel, replacement, or Host shutdown; existing saved settings are preserved when pairing is abandoned or fails. The existing credential provider stores secrets, while configuration reads return only presence. No secret, challenge code, message body, or DingTalk webhook URL is written to the connection JSON.

Settings → IM integrations also exposes the v2 cloud organization & member publishing panel for locally authored employees and supported standing teams (`document`, `case`, `comms`), plus decoupled publish-action slots on employee details (`assistants.detail.actions`) and standing-team views (`assistants.team.header.actions`) that save offline drafts when disconnected. Connect to an organization without Feishu using an invite code and verification code (or first-device SSH enrollment), run restricted Linux installation against an IT-initialized server bundle (`octopus-server-init.sh`) over the OS-isolated native desktop administrator broker (macOS `LOCAL_PEERPID` signing proxy, `LocalAuthentication.framework` owner confirmation, hardware `sk-*` SSH keys, and session-bound TLS pins; fails closed with manual IT fallback where OS isolation is unavailable), select workspace files with SHA-256 previews and live re-verification before submitting, and approve, activate, reject, or roll back exact revisions from the durable Linux approval inbox.

<a id="understand-the-implementation"></a>
## Understand the implementation

The patch inserts the `desktop-im` Host service; its Client half contributes a localized settings section and shell-owned toast. `src/controller.ts` serializes settings transactions, temporary guided pairing attempts, and connection lifetimes so a channel never opens concurrent local listeners. Pairing opens a temporary normalized `FeishuTransport` or `DingTalkTransport` through `createDesktopImPairingTransport` with no ingress database, Agent loop, card channel, or outbound send route; confirmation derives identity strictly from server-side matched state and validates `attemptId`. `im-feishu/desktop` supplies direct single-user composition with SQLite inbox/outbox, receipts, exact operator bindings and existing Session reconciliation. It opens no tenant TCP server and does not claim cross-UID isolation. The card channel exposes only bound publication and callback capabilities. It drains admitted operations on close; disabling or replacing credentials persists a fresh authorization generation before replacement. Ordinary shutdown preserves the generation.

Configuration files live under `$DSH_HOME/profiles/desktop/im/`. One desktop Host owns the settings directory; each platform owns a delivery database. Changing the authorized identity or workspace selects separate delivery state. Deployment limits, dispatch interval, pairing challenge timeout (`pairingTimeoutMs`), and shutdown deadline are configurable on the Host row. A corrupt settings file is retained and reported for its channel. The overlay bundles its IM adapters and storage libraries; stable application defaults do not acquire experimental dependencies.

### Remote data

The Participant Room Host uses the optional `ctx.imParticipantRoom` port when the team runtime shares its process. For a separate runtime, it uses the configured TLS endpoint and verifies participant pairing before reading task results.

| Type | Meaning |
|---|---|
| `ImChannel` | Feishu or DingTalk channel selector |
| `ConnectionConfig` | Non-secret app, operator, workspace and model settings |
| `ImPairingIdentity` | Server-derived app, organization, chat and sender IDs captured during guided pairing |
| `ImPairingState` | In-memory pairing attempt status, copyable code while listening, expiry and detected identity |
| `BeginPairingInput` | App credentials and optional expected private chat ID to open a pairing listener |
| `ConfirmPairingInput` | Matched attempt ID and local workspace, provider and model to commit server-derived binding |
| `ImSnapshot` | Saved configuration, enabled choice, secret presence, socket phase, error category and optional pairing state |
| `ParticipantRoomEndpointInput` | TLS endpoint and optional certificate, fingerprint and timeout |
| `ParticipantRoomStatus` | Endpoint configuration, paired connection and selected task |
| `DesktopParticipantRoomRead` | Authorized task view, pairing prompt or access status |
| `ResidentAdminStatus` | Non-secret Linux resident admin endpoint, enrollment, capability, and local Feishu ownership status |
| `PublishCandidate` | Locally authored employee or standing team candidate with roster support and local-only dependency summary |
| `CloudPreflightResult` | Derived portable release manifest, desktop preflight report, applied remediations, and inventory source |
| `CloudStageResult` | Staged Linux revision record, Linux validation report, and idempotent replay flag |
| `CloudActivateResult` | CAS-activated or rolled-back Linux revision and active generation state |
| `CloudInspectResult` | Redacted Linux resident service snapshot with revisions, bound routes, challenges, and audit entries |
| `CloudGroupBindingBeginResult` | Short-lived single-use guided Feishu group binding challenge and copyable code |
| `CloudGroupBindingConfirmResult` | Confirmed Feishu group route record and settled challenge status |

<a id="model-experience"></a>
## Model Experience

Indirectly, through the [IM delivery service](../im-feishu/README.md), which owns human prompt admission and model requests.

#### KV Cache effect

None from settings operations; the IM delivery service and selected Agent preset own request tokens and cache reuse.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- This is a single-user desktop connection, not the Linux systemd multi-tenant deployment. Guided pairing captures the exact platform IDs locally without guessing display names or requesting extra contact scopes, while manual setup remains available for managed or scripted setups. The first desktop integration supports one authorized private-chat/user tuple per channel. Local desktop settings cannot detect every external resident listener connected under the same App ID. The generic card registry uses the same Feishu connection; optional question features register their own consumers without changing free-text routing. Existing tool approval policy still applies. Real Feishu/DingTalk app permissions, subscriptions and end-to-end private-message round trips require an authorized live test application; keyless normalizer, transport, RPC, and WebKit fixture tests do not establish live platform qualification.
- Cloud publishing and organization onboarding from Settings → IM integrations and the assistant/team slots cover non-Feishu enrollment, OS-isolated macOS native broker SSH install/verification, workspace file preview with live re-check, durable Linux approval inbox (`pending → approved → activated` and rollback), and cross-UID ingress-only Feishu DM dispatch in unit, RPC, WebView, and clean-Linux Docker systemd qualification tests. On macOS production builds, privileged SSH actions require a hardware `sk-*` security key and `LocalAuthentication` confirmation (non-macOS or unisolated environments fail closed to manual IT workflows). Live Feishu platform delivery, physical FIDO2 key confirmation across two real machines, production-signed release artifacts, and signed macOS DMG / Windows EXE installers remain separate gates.

<a id="dev-note"></a>
### Dev Note

The existing [IM service](../im-feishu/README.md) owns delivery semantics. Installed-flow acceptance rejects absolute filesystem imports, including Windows build paths. The [desktop settings design](../../../.plans/feature-expansion-2026-10-24/desktop-im-settings-design.md) records the local execution model.
