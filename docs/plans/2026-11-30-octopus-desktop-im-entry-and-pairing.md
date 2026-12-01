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

## Local pairing proposal

Make a two-step guided pairing flow the default for first-time local setup: first enter the app ID and secret (plus an optional pasted private chat ID if the user already copied it from the client), then click `Generate pairing code`, send the short-lived single-use code in the bot DM, and confirm the detected organization, chat, and sender before activating the binding. Move the raw three authorization IDs under `Manual setup / Advanced settings` for managed or scripted deployments. Existing approved bindings display the authorized person and organization and support explicit re-pairing, with no auto-binding on the first incoming message. Accept a pairing code only from a human in an authenticated bot DM on the intended app and, when supplied, in that exact chat. The connection in pairing mode handles only pairing events. Expired codes, group messages, mismatches, and unsolicited first messages grant no access. Changing the app or authorization scope requires a fresh confirmation.

## Resident service ownership

The deployment administrator provisions the service address and TLS trust settings through a managed desktop profile or installer. The desktop shows the configured service and pairing status. Existing resident bots use only the resident service pairing from their authorized DM: a participant confirms a one-time code in their verified Feishu DM and opens authorized tasks through `Team Room`. Because Feishu delivers each long-connection event to one random client connected under the same App ID, do not suggest adding a local desktop connection with the same App ID for an active resident bot. The room links users to pairing when the service is configured and shows whom to contact when provisioning is missing. Service credentials, project access, team routing, and publication policy stay on the server. [Feishu event subscription](https://open.feishu.cn/document/ukTMukTMukTM/uYDNxYjL2QTM24iN0EjN/event-subscription-configure-)

Model the deployment operator, participant, and project publication approver as distinct authorities. The pilot already enforces participant and project approval permissions. An administrator-managed desktop provisioning workflow and its access rules require a separate design and acceptance decision. [Participant Room Host](../../packages/experimental/desktop-im/README.md#understand-the-implementation)

## Acceptance

Verify field hints, required-field feedback, and saved-secret behavior for Feishu and DingTalk in the installed desktop. An authorized platform account must complete a private-message round trip before claiming live setup qualification. For a later pairing release, verify valid codes, mismatched chats, group messages, replay, expiry, and revocation. Qualify resident viewing with a provisioned TLS endpoint and two users with distinct project grants, and repeat after access is revoked.
