---
description: "DingTalk Stream private and opt-in group delivery with durable acknowledgement, bounded replies, and separately qualified proactive sends."
kind: "package-library"
---

# @deepseek-ai/dsh-experimental-im-dingtalk

English | [中文](README.zh.md)

## Summary

Receive authenticated DingTalk bot private messages and opt-in `@bot` group messages, acknowledge durable acceptance, reply through the message’s session webhook, and optionally dispatch separately qualified proactive OpenAPI messages. The transport rejects unsupported identities, unmentioned group traffic when required, and unsupported message formats before admission. It is consumed by the experimental IM ingress composition and does not launch an application by itself.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

<a id="use-this-package"></a>
## Use this package

### When to use it

Use the transport from an explicitly configured IM ingress profile. Its acceptor must persist messages before resolving acceptance; a storage exception withholds the SDK socket acknowledgement. The SDK ignores returned callback acknowledgements, so the transport explicitly calls `socketCallBackResponse` only after durable acceptance or definitive rejection.

### Entry point

Octopus administrators can configure the Linux pilot's DingTalk Stream from the desktop on a server with cloud ingress already enabled. Alongside legacy single-operator binding, the profile supports organization challenge-bound private participants and opt-in bound group routes (`allowGroupChat` and `requireBotMentionInGroup`) alongside Feishu, without expanding permissions on group entry. Immediate replies use the message's unexpired session webhook, while proactive OpenAPI delivery requires explicit separate qualification (`proactiveDeliveryEnabled` and `robotCode`). The native broker writes the DingTalk environment separately and waits for the live Stream before reporting success. See [Desktop IM](../desktop-im/README.md#use-this-package) for the setup flow.

The [module exports](src/index.ts) provide `DingTalkTransport`, `DingTalkProactiveClient`, the configuration schema, normalizer, and session-webhook outbound client. `start()` verifies the SDK connected flag; a resolved SDK connection promise alone does not establish readiness. `close()` blocks admission and awaits owned work within its configured deadline.

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The [normalizer](src/dingtalk-normalizer.ts) binds the configured application and organization to the sender and conversation, enforcing `allowGroupChat` (default `false`) and `requireBotMentionInGroup` (default `true`) for group frames. Stable message IDs deduplicate delivery; socket message IDs correlate acknowledgements. The private ingress database retains the official HTTPS reply capability and expiry; neither is forwarded into the tenant Session. The [session-webhook outbound client](src/dingtalk-outbound.ts) requires explicit successful platform response fields, rejects redirects and foreign origins, and treats ambiguous network outcomes as unknown; accepted webhook replies have no platform message ID. The separate [proactive OpenAPI client](src/dingtalk-outbound.ts) acquires OAuth2 tokens against `api.dingtalk.com`, sends `oToMessages/batchSend` or `groupMessages/send`, and returns `platform_accepted` (`processQueryKey`), which stays distinct from confirmed recipient receipt.

</details>

<a id="model-experience"></a>
## Model Experience

### Normalized private text

#### What the model sees

This library does not construct model requests. The consuming ingress decides whether to admit normalized `text` as an authenticated human prompt. Transport credentials and session-webhook URLs remain outside model context.

#### Token effect

Admitted message text contributes ordinary user prompt tokens; transport metadata contributes none.

#### KV Cache effect

The transport does not alter the model request prefix; the consuming runtime owns context assembly.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Qualification scope** — local source and installed disposable Linux checks passed independent review. Live platform delivery, production deployment, physical two-host SSH and CI execution remain separate unrun gates; see the [expansion acceptance](../../../.plans/feature-expansion-2026-10-24/expansion-completion.md).

- Text messages in private chats and opt-in bound groups (`allowGroupChat: true`); attachments remain `pending_qualification` and are rejected until qualified.
- Immediate replies require an unexpired official session-webhook capability, while proactive delivery requires separate qualification and reports `platform_accepted` rather than confirmed recipient receipt; unknown or already-started sends are never automatically replayed.
- Human approval cards remain `desktop_fallback_only` on DingTalk; sensitive approvals route through the Desktop broker or fail closed.
- Local SDK and loopback HTTP tests do not establish live application authorization or delivery. A designated test application and operator must be verified separately.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
