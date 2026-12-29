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

Open Settings → IM integrations to receive private messages and run tasks on this computer while Octopus stays open. First-time Feishu local setup defaults to zero-prerequisite one-scan QR onboarding (`Create & connect via Feishu QR`, supporting Feishu and Lark via `registerApp` with `preset: false` and 12 tenant scopes, automatically provisioning a private `0700` standalone workspace under `$DSH_HOME/profiles/desktop/im/workspaces/feishu` and resolving the configured default provider/model when none are specified upfront, checking `0700` before app registration when a custom folder is supplied, probing `bot/v3/info`, `application/v6/scopes`, and an `open_id` welcome message, persisting an unactivated app in `feishu-pending.json` for retry without creating duplicate apps, preserving an active bot until the replacement connects, and allowing direct post-connect workspace/model updates via `Apply workspace & model`); the legacy 120-bit guided pairing code remains available under a collapsed disclosure, and DingTalk defaults to two-step guided pairing (`Client ID (AppKey)` / `Client Secret (AppSecret)`). Enter app credentials and an optional expected private chat ID, click `Generate pairing code`, send that exact single-use 120-bit code to your bot in a 1-on-1 private chat, verify the detected exact platform IDs (`appId`, `tenantId`, `chatId`, `senderId`), choose your local workspace, provider, and model, and click `Confirm and save binding` (saving OFF until you explicitly click `Enable`). Existing approved bindings show their exact authorized IDs, distinguish `Connected (waiting for first DM)` from `Connected (inbound verified)`, and provide an explicit `Re-pair` action (requiring explicit `Disable` first while running; blank secret reuse is allowed only for the same saved App ID). `Manual setup / Advanced settings` remains available with Feishu/Lark domain selection and exact `aria-describedby` hints (`header.tenant_key` or flattened `tenant_key` distinct from admin console `企业编号`, `message.chat_id`, and `sender.sender_id.open_id` for Feishu; `senderCorpId`, `conversationId`, and `senderId` for DingTalk, never `chatbotCorpId` or `senderStaffId`). Bots served by an organization's resident service belong in the resident Participant Room pairing flow; Feishu delivers each long-connection event to one random connected client per App ID. You can enter the local path to a hardware-backed OpenSSH signing key while the native security check is pending. SSH actions require the check to succeed.

Save or confirm settings, optionally run `Test platform connection`, then explicitly enable the channel. Saving manual changes stops that channel and requires an explicit enable. A first-time secret is required; once saved, leaving the secret blank retains the stored value for manual saves and same-app re-pairing. `Test platform connection` verifies app credentials and platform authentication only, without admitting messages or invoking a model; after enabling, send a bot DM to verify the private-message round trip.

Keep the desktop running while connected. Disable closes admission, cancels owned Agent work and awaits disposal. An enabled choice restores on relaunch; failed startup remains visible as an error. Pairing challenges stay strictly in memory with a configurable `pairingTimeoutMs` lifetime and close their transient socket on match, expiry, cancel, replacement, or Host shutdown; existing saved settings are preserved when pairing is abandoned or fails. The existing credential provider stores secrets, while configuration reads return only presence. No secret, challenge code, message body, or DingTalk webhook URL is written to the connection JSON.

Settings → IM integrations provides organization onboarding and publishing for local employees and supported standing teams (`document`, `case`, `comms`). In “Connect my Linux server”, enter an SSH login address, choose an existing key file, and verify the host. Desktop checks server permissions and the installed service, verifies the administrator-supplied offline server package before an installation or update, and offers Mac device registration or session renewal for the selected organization. The native broker checks macOS user presence and holds the short-lived administrator session. Members can join through invitations. From employee or team details, choose the audience and submit for approval. For a release with supporting documents, open attachments, select a folder and check individual files. A single submission checks the local release and validates it on Linux before sending it to the approval inbox. Activation and Feishu access are separate steps. Group document access becomes available after selecting files. If activation fails after approval, reopen the approved request and retry activation. Repeating the same submission from the same device reuses a pending request with the same release and audience. Check its request ID in the approval inbox.

An administrator can enable direct publishing in **AI employees → Organization employees** after updating the Linux service with its signed offline package. A member chooses **Publish to everyone** from an individual employee’s publication form. Joined members can open the shared directory and start private conversations that run on Linux using the organization’s model. Each employee has its own active version. Administrators can remove an employee or close direct publishing for future releases. Send each new member an invitation with an organization HTTPS address reachable from their device. A registered administrator’s Mac automatically restores its saved Linux SSH tunnel with single-flight bounded retry, shows connected only when the organization is reachable, persists manual disconnect across relaunch, surfaces targeted recovery for revoked devices, changed host/TLS trust, or unavailable keys, and verifies an expired administrator session in context before resuming protected actions. Under **Feishu & advanced**, the administrator can test, configure, or rotate Linux cloud Feishu ingress using a native macOS secure prompt for the App Secret, verify pilot users via 1:1 DM codes to grant or revoke per-user Feishu access without implicit group grants, and bind Feishu groups directly. The connection test reports whether credentials, the WebSocket, and the route are ready. Before setup, testing reports that Feishu is unconfigured and retains any App ID entered in the form.

In **Feishu & advanced**, select **Reply in the original group** under the group delivery policy and confirm that group’s binding. To change an existing group, run the same verification in that group and confirm the new policy. Give each group member Feishu access before testing. The full reply is visible to everyone in the group.

In **Settings → IM integrations → DingTalk**, a registered Mac administrator can configure a published internal Stream bot for one authorized private text chat on the saved Linux server. The Linux resident needs an active release that permits verified private messages for this binding. Use the local pairing to fill Client ID, organization, sender, and private chat, or take `senderCorpId`, `senderId`, and `conversationId` from the same bot DM event. Disable the local listener before enabling the same Client ID on Linux. **Configure & enable cloud DingTalk** collects AppSecret in the macOS secure prompt. **Test cloud DingTalk** checks the cloud connection, then a message from the authorized private chat verifies the model reply.

<a id="understand-the-implementation"></a>
## Understand the implementation

The patch inserts the `desktop-im` Host service; its Client half contributes a localized settings section and shell-owned toast. `src/controller.ts` serializes settings transactions, temporary guided pairing attempts, and connection lifetimes so a channel never opens concurrent local listeners. Pairing opens a temporary normalized `FeishuTransport` or `DingTalkTransport` through `createDesktopImPairingTransport` with no ingress database, Agent loop, card channel, or outbound send route; confirmation derives identity strictly from server-side matched state and validates `attemptId`. `im-feishu/desktop` supplies direct single-user composition with SQLite inbox/outbox, receipts, exact operator bindings and existing Session reconciliation. It opens no tenant TCP server and does not claim cross-UID isolation. The card channel exposes only bound publication and callback capabilities. It drains admitted operations on close; disabling or replacing credentials persists a fresh authorization generation before replacement. Ordinary shutdown preserves the generation.

Configuration files live under `$DSH_HOME/profiles/desktop/im/`. One desktop Host owns the settings directory; each platform owns a delivery database. `src/feishu-qr.ts` manages durable `feishu-pending.json` staging, crash-safe switch rollback, and `0700` preflight while omitting `domain` from `feishu.json` for Feishu so older builds remain readable and writing `domain: 'lark'` only for Lark. Changing the authorized identity or workspace selects separate delivery state. Deployment limits, dispatch interval, pairing challenge timeout (`pairingTimeoutMs`), and shutdown deadline are configurable on the Host row. A corrupt settings file is retained and reported for its channel. The overlay bundles its IM adapters and storage libraries; stable application defaults do not acquire experimental dependencies.

### Remote data

The Participant Room Host uses the optional `ctx.imParticipantRoom` port when the team runtime shares its process. For a separate runtime, it uses the configured TLS endpoint and verifies participant pairing before reading task results.

| Type | Meaning |
|---|---|
| `ImChannel` | Feishu or DingTalk channel selector |
| `FeishuDomain` | Feishu (`feishu`) or Lark (`lark`) platform domain selector |
| `ConnectionConfig` | Non-secret app, operator, workspace and model settings |
| `ImPairingIdentity` | Server-derived app, organization, chat and sender IDs captured during guided pairing |
| `ImPairingState` | In-memory pairing attempt status, copyable code while listening, expiry and detected identity |
| `FeishuQrState` | One-scan Feishu/Lark QR registration status, QR URL, scope diagnostics, and pending app metadata |
| `BeginFeishuQrInput` | Workspace, provider, model, optional domain, and `0700` confirmation to start Feishu QR registration |
| `RetryFeishuPendingInput` | Optional workspace, provider, model, and `0700` confirmation to retry or finish a staged Feishu app |
| `BeginPairingInput` | App credentials and optional expected private chat ID to open a pairing listener |
| `ConfirmPairingInput` | Matched attempt ID and local workspace, provider and model to commit server-derived binding |
| `ImSnapshot` | Saved configuration, enabled choice, secret presence, socket phase, inbound verification flag, error category, and optional pairing/QR state |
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
| `CloudAuthorizedTaskClient` | Authorized cloud task progress, parsed attachment statuses, source citations, and accessible immutable artifacts |
| `CloudContinuationReferenceClient` | Digest-verified local import metadata tying a downloaded cloud artifact version back to its cloud task and revision |
| `CloudProjectPublicationRecordClient` | Durable single-inbox project review record covering private-to-group publications, cross-project handoffs (`handoff:*`), and renewed disclosure approvals (`disclosure:*`) with exact payload binding digest, designated approvers, and reconciliation state |
| `ProjectPublicationBrokerContextClient` | Enrolled-member endpoint trust and challenge-bound single-use Ed25519 `actionProof` bundle prepared for non-host native confirmation without exposing raw bearer tokens or device private keys |
| `CloudPhaseDReadinessClient` | Versioned Phase D connector readiness snapshot reporting tool mounting, provider non-idempotency flags, enrolled resources, write counts, and live disables |
| `CloudConnectorWriteClient` | Durable single-field business write record with projected preview, immutable `bindingDigest`, approval proof metadata, settlement state, and reconciliation audit |
| `CloudConnectorWriteBrokerContext` | Pinned TLS trust anchor and single-use Ed25519 `actionProof` prepared by the Host for native `admin_broker_confirm_connector_write` confirmation without exposing raw bearer tokens |
| `CloudProjectAgentIdentityClient` | Public least-privilege project agent execution identity ACL and lifecycle view (`active`, `renewal_required`, `disabled`, `revoked`) without secret material |
| `CloudTenantScheduleCeilingsClient` | Host-admin tenant-wide schedule ceilings and Linux project dispatcher enablement settings |

<a id="model-experience"></a>
## Model Experience

Indirectly, through the [IM delivery service](../im-feishu/README.md), which owns human prompt admission and model requests.

#### KV Cache effect

None from settings operations; the IM delivery service and selected Agent preset own request tokens and cache reuse.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- This is a single-user desktop connection, not the Linux systemd multi-tenant deployment. Guided pairing captures the exact platform IDs locally without guessing display names or requesting extra contact scopes, while manual setup remains available for managed or scripted setups. The first desktop integration supports one authorized private-chat/user tuple per channel. Local desktop settings cannot detect every external resident listener connected under the same App ID. The generic card registry uses the same Feishu connection; optional question features register their own consumers without changing free-text routing. Existing tool approval policy still applies. Real Feishu/DingTalk app permissions, subscriptions and end-to-end private-message round trips require an authorized live test application; keyless normalizer, transport, RPC, and WebKit fixture tests do not establish live platform qualification.
- Managed organizations can require the hardware-backed SSH workflow in Advanced settings. Native administrator operations require an isolated macOS broker. An ordinary member device can join, submit and view authorized results without an administrator session.
- Cloud release review supports per-file `groupReadablePaths` selection and opt-in `enableProjectMaterialTools`. Ordinary enrolled devices inspect authorized tasks, pull SHA-256-verified deliverables atomically into a local folder for continuation without static Team Room configuration (recording downloaded local continuation metadata in `ctx.projectWorkspaces` when mounted), forward authoritative vault `sourceAudienceScope` and disclosure/approval metadata across `CloudProjectHubBridge.downloadAssetToLocal`, `CloudPublishStore.stageRelease`, `submitPublicationRequest`, and `publishSharedEmployee`, and submit private-to-group publications, cross-project handoffs, and renewed disclosure review requests. Designated non-host project managers approve, reject, or reconcile all three review categories inside the single `CloudProjectPublicationInboxSection` inbox through the separate Tauri `admin_broker_confirm_project_publication` native confirmation path using challenge-bound single-use Ed25519 `actionProof` (never passing raw device bearer tokens to the renderer, never exposing a duplicate review queue, and never opening a host-admin SSH session), while keeping v5 readers isolated unless `includeProjectDetails: true` is negotiated.
- Under **Settings → IM integrations → Schedules**, SSH-verified host administrators configure tenant-wide schedule ceilings and the Linux project dispatcher toggle, provision, rotate, renew, disable, re-enable, or permanently revoke dedicated least-privilege project agent execution identities, and emergency-disable project schedules via native `admin_broker_privileged_request` confirmations; **Settings → IM integrations → DingTalk** enforces verified 1:1 DM member binding before enabling group binding for a project. Designated project managers manage project-owned schedules inside Project Space via `admin_broker_confirm_project_schedule` with single-use Ed25519 `actionProof` and zero host-admin privileges.
- Under **Settings → IM integrations → Business Connectors**, administrators enroll or revoke one institution-approved Feishu Base test resource, bind, rotate, or revoke delegated user or caller-scoped gateway credentials (clearing secret inputs immediately without rendering raw tokens), and live-disable individual per-audience connector capabilities through isolated native `admin_broker_privileged_request` confirmations. The Approval Inbox displays active connector grants and exact v5 per-audience positive, negative, masked, and restore `connectorCapabilityDiffs` while keeping v1–v4 servers wire-compatible. Enrolled members preview strictly projected fields and prepare single-field plain-text marker updates, and designated approvers confirm approvals, rejections, or uncertain-write reconciliations through the dedicated `admin_broker_confirm_connector_write` path using single-use Ed25519 action proofs (never raw bearer tokens or direct publishing). Live Feishu Base platform access and packaged production builds remain separate qualification gates.

<a id="dev-note"></a>
### Dev Note

The existing [IM service](../im-feishu/README.md) owns delivery semantics. Installed-flow acceptance rejects absolute filesystem imports, including Windows build paths. The [desktop settings design](../../../.plans/feature-expansion-2026-10-24/desktop-im-settings-design.md) records the local execution model.
