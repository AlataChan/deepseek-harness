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

Open Settings → IM integrations to receive private messages and run tasks on this computer while Octopus stays open. Each channel card uses platform-specific credential labels (`App ID` / `App Secret` for Feishu; `Client ID (AppKey)` / `Client Secret (AppSecret)` for DingTalk) and links concise `aria-describedby` help to every required field. Platform handshakes use only the app credentials; Octopus separately enforces the exact organization, private-chat, and sender tuple (`header.tenant_key` or flattened `tenant_key`, `message.chat_id`, and `sender.sender_id.open_id` for Feishu; `senderCorpId`, `conversationId`, and `senderId` for DingTalk, never `chatbotCorpId` or `senderStaffId`). Select an existing model provider, model, and absolute workspace directory owned by the desktop user; group chats and other operators are rejected.

Save settings, run `Test platform connection`, then enable the channel. Saving changes stops that channel and requires an explicit enable. A first-time secret is required; once saved, leaving the secret blank retains the stored value. `Test platform connection` verifies app credentials and platform authentication only, without admitting messages or invoking a model; after enabling, send a bot DM to verify the private-message round trip.

Keep the desktop running while connected. Disable closes admission, cancels owned Agent work and awaits disposal. An enabled choice restores on relaunch; failed startup remains visible as an error. The existing credential provider stores secrets, while configuration reads return only presence. No secret is written to the connection JSON.

<a id="understand-the-implementation"></a>
## Understand the implementation

The patch inserts the `desktop-im` Host service; its Client half contributes a localized settings section and shell-owned toast. `src/controller.ts` serializes settings transactions and connection lifetimes. `im-feishu/desktop` supplies direct single-user composition with SQLite inbox/outbox, receipts, exact operator bindings and existing Session reconciliation. It opens no tenant TCP server and does not claim cross-UID isolation. The card channel exposes only bound publication and callback capabilities. It drains admitted operations on close; disabling or replacing credentials persists a fresh authorization generation before replacement. Ordinary shutdown preserves the generation.

Configuration files live under `$DSH_HOME/profiles/desktop/im/`. One desktop Host owns the settings directory; each platform owns a delivery database. Changing the authorized identity or workspace selects separate delivery state. Deployment limits, dispatch interval and shutdown deadline are configurable on the Host row. A corrupt settings file is retained and reported for its channel. The overlay bundles its IM adapters and storage libraries; stable application defaults do not acquire experimental dependencies.

### Remote data

The Participant Room Host uses the optional `ctx.imParticipantRoom` port when the team runtime shares its process. For a separate runtime, it uses the configured TLS endpoint and verifies participant pairing before reading task results.

| Type | Meaning |
|---|---|
| `ImChannel` | Feishu or DingTalk channel selector |
| `ConnectionConfig` | Non-secret app, operator, workspace and model settings |
| `ImSnapshot` | Saved configuration, enabled choice, secret presence, socket phase and sanitized error category |
| `ParticipantRoomEndpointInput` | TLS endpoint and optional certificate, fingerprint and timeout |
| `ParticipantRoomStatus` | Endpoint configuration, paired connection and selected task |
| `DesktopParticipantRoomRead` | Authorized task view, pairing prompt or access status |

<a id="model-experience"></a>
## Model Experience

Indirectly, through the [IM delivery service](../im-feishu/README.md), which owns human prompt admission and model requests.

#### KV Cache effect

None from settings operations; the IM delivery service and selected Agent preset own request tokens and cache reuse.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- This is a single-user desktop connection, not the Linux systemd multi-tenant deployment. IDs currently come from the platform developer console. The first desktop integration supports one authorized private-chat/user tuple per channel. The generic card registry uses the same Feishu connection; optional question features register their own consumers without changing free-text routing. Existing tool approval policy still applies. Real Feishu/DingTalk app permissions, subscriptions and end-to-end replies require an authorized test application; synthetic transport tests do not establish those results.

<a id="dev-note"></a>
### Dev Note

The existing [IM service](../im-feishu/README.md) owns delivery semantics. Installed-flow acceptance rejects absolute filesystem imports, including Windows build paths. The [desktop settings design](../../../.plans/feature-expansion-2026-10-24/desktop-im-settings-design.md) records the local execution model.
