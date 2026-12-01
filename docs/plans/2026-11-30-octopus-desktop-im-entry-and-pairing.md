# Octopus desktop IM setup and pairing plan

English | [中文](2026-11-30-octopus-desktop-im-entry-and-pairing.zh.md)

## Settings entry

Keep one `Settings → IM` page. Show `Receive messages on this computer` for the existing Feishu and DingTalk private-chat connectors. Each connector shows its connection status and the requirement to keep Octopus open. Add `Connect to an organization’s resident service` when that deployment offers the desktop Participant Room. The resident service executes work on its Linux host and displays only authorized tasks in the desktop room. [Resident runtime](../../packages/experimental/im-feishu/README.md)

## Local connector fields

The client opens the platform connection with the app ID and secret. Octopus separately requires the organization, private chat, and sender IDs for the private-chat authorization check. Until pairing can capture those IDs, keep all three required and show a short hint at each field. Workspace, model provider, and model are also required by Octopus for local execution. [Desktop connector](../../packages/experimental/desktop-im/README.md) · [Feishu long connection](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/server-side-sdk/nodejs-sdk/handling-events) · [DingTalk Stream protocol](https://opensource.dingtalk.com/developerpedia/docs/learn/stream/protocol/)

| Field | Feishu source | DingTalk source |
| --- | --- | --- |
| App ID and secret | App credentials in the developer console | `Client ID` and `Client Secret` in App Information |
| Organization ID | `header.tenant_key` in the receive-message event, or `tenant_key` in the SDK event (viewable in `Log Search → Event Log Search`; distinct from the admin console `Company Code` / 「企业编号」) | `senderCorpId` from the robot callback |
| Authorized private chat ID | `message.chat_id` in the bot DM event | `conversationId` from the bot DM callback |
| Authorized sender ID | `sender.sender_id.open_id` in the same Feishu event | `senderId` from the same callback |
| Workspace, provider, and model | Select the local folder and an existing model route | Select the local folder and an existing model route |

Label the current action `Test platform connection`. Report an authenticated connection separately from a verified DM. Show when a saved secret is present and let an empty secret field retain it. [Feishu message IDs](https://open.feishu.cn/document/server-docs/im-v1/message/intro) · [Feishu event logs](https://open.feishu.cn/document/server-docs/event-subscription-guide/event-subscription-configure-/encrypt-key-encryption-configuration-case) · [DingTalk credentials](https://opensource.dingtalk.com/developerpedia/docs/explore/tutorials/stream/bot/nodejs/create-bot/)

## Local guided pairing (delivered in S6)

First-time local setup now defaults to a two-step guided pairing flow: enter the app ID and secret (plus an optional expected private chat ID), click `Generate pairing code`, send the short-lived single-use 120-bit code in the bot DM, verify the detected exact platform IDs (organization, chat, and sender without guessing display names or requesting extra contact scopes), choose local workspace, provider, and model, and click `Confirm and save binding` (saving OFF until explicitly enabled). The raw three authorization IDs (including the Feishu `企业编号` distinction) live under `Manual setup / Advanced settings` for managed or scripted deployments. Existing approved bindings display their exact authorized IDs and support explicit `Re-pair` (requiring explicit `Disable` while running, and permitting blank secret reuse only for the same saved app), with no auto-binding on unsolicited incoming messages. The transient pairing listener uses the real Feishu and DingTalk normalizers with no ingress database, Agent loop, card channel, or outbound send route; expired codes, group messages, bot senders, mismatched apps/chats, replays, and ordinary messages grant no access. Confirmation validates `attemptId` and derives binding identity strictly from server-side state, keeping challenge state in memory only and preserving prior saved config when pairing is cancelled, expires, or fails.

## Resident service ownership

The deployment administrator provisions the service address and TLS trust settings through a managed desktop profile or installer. The desktop shows the configured service and pairing status. Existing resident bots use only the resident service pairing from their authorized DM: a participant confirms a one-time code in their verified Feishu DM and opens authorized tasks through `Team Room`. Because Feishu delivers each long-connection event to one random client connected under the same App ID, Settings → IM explicitly warns against adding a local desktop connection for an active resident bot without claiming local detection of external listeners. The room links users to pairing when the service is configured and shows whom to contact when provisioning is missing. Service credentials, project access, team routing, and publication policy stay on the server. [Feishu event subscription](https://open.feishu.cn/document/ukTMukTMukTM/uYDNxYjL2QTM24iN0EjN/event-subscription-configure-)

Model the deployment operator, participant, and project publication approver as distinct authorities. The pilot already enforces participant and project approval permissions. An administrator-managed desktop provisioning workflow and its access rules remain deferred to a separate design and acceptance decision. [Participant Room Host](../../packages/experimental/desktop-im/README.md#understand-the-implementation)

## Acceptance

Keyless unit, RPC, real-normalizer Feishu/DingTalk transport fixture, and WebKit browser tests cover default guided pairing, manual fallback, localized `aria-describedby` hints, valid optional/absent chat IDs, mismatched apps/chats, group/bot messages, replay, expiry, cancel, startup failure, zero leaked secrets, and post-enable exact authorization. Rebuilt-package installed verification and live authorized-account private-message round trips remain required before claiming live Feishu or DingTalk qualification. Qualify resident viewing with a provisioned TLS endpoint and two users with distinct project grants, and repeat after access is revoked.
