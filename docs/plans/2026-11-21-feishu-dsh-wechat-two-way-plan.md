# Two-way WeChat operations from Feishu via DSH

English | [中文](2026-11-21-feishu-dsh-wechat-two-way-plan.zh.md)

**Status**　Revised draft for review. Section 6 proposes default settings pending review confirmation.

**Goal**　Direct "Observer Gamma" from Feishu to send text messages to three approved friends and designated group chats, and to publish text Moments on demand. When friends, group members, or Moments readers reply, DSH notifies you on Feishu, sends manual replies at your instruction, or replies automatically within explicitly authorized scopes.

## 1. User workflows

| Scenario | Feishu command or automatic trigger | Execution outcome |
| --- | --- | --- |
| Message friend | "Send WeChat to Aming: Monday afternoon works" | Verifies the friend's WeChat identity, sends the exact text, and reports the sender-side receipt |
| Message group | "Post to Options M-Blade Club: Tonight's recap is updated" | Verifies the registered target group and sends the exact text |
| Publish Moment | "Post a Moment visible to friends: Updated tonight's recap" | Verifies text and audience before publishing; tracks on-demand posts separately from scheduled daily reports |
| Read replies | "Check what Aming just replied" | Reads recent messages in that conversation and displays speaker, text, and message position |
| Follow-up reply | "Reply to that last message: Sounds good, see you Monday" | Resolves the source message from the notification or recent read log and replies in the original conversation |
| Proactive alert | An approved friend messages, or someone in a designated group `@mentions` Observer Gamma, quotes its message, or `@all`s | Sends a Feishu notification carrying a message reference ID for follow-up actions |
| Unattended auto-reply | An incoming friend message, group trigger, or comment arrives in an auto-reply-enabled scope | DSH drafts a reply under that conversation's rules, sends it in the original chat or comment thread, and logs the receipt for Feishu |
| Moments comments | "Read comments on my latest Moment" / "Reply to Aming's comment: Thanks" | Locates by post and comment; supports alerts, manual replies, and per-post opt-in auto-replies |

When recipient and body are stated explicitly, DSH sends directly within the authenticated Feishu turn as today. When you say "reply to that last one", context must uniquely identify one recorded message; if multiple chats, comments, or posts share a name, Feishu lists candidates so you pick the exact target.

All three friends support manual sends and inbound alerts; designated groups support manual posts and on-demand history reads. Auto-reply is enabled per friend, group, or post and can be paused globally. Omitted Moments visibility defaults to "Friends". Group triggers, reply policies, and alert cadence are defined in Section 6. Messages and Moments start with plain text.

## 2. Current baseline and approach selection

Three production paths already exist. `octopus-ingress` authenticates the Feishu operator, DSH calls the `octopus-operations` broker over the `server_ops` MCP server, and single-friend sends are verified by WeChat ID and dispatched by the WeChat desktop worker. Gamma's daily Moment report uses a separate scheduled queue that already verifies body text and visibility. "Options M-Blade Club" has already received manual test messages from the same desktop account. Group sends, on-demand Moments, inbound collection, and Moment comments still need dedicated DSH operations. [Original Linux operations & WeChat plan](2026-11-06-linux-operations-wechat.md) · [Operations README](../../scripts/linux-operations/README.md)

| Option | Suitability |
| --- | --- |
| **Reuse the Linux WeChat desktop with structured operations and two-way queues** | Preferred. Preserves the existing personal account, contacts, groups, and Moments. Recipient, parent comment, and post verification must be checked per action, and client UI updates can affect recognition. |
| Add outbound send commands only | Faster for outbound sends, while inbound alerts, auto-replies, and comments still require separate work. |
| Switch to a channel with official messaging APIs | Better suited for long-term unattended bots, whereas migrating existing personal groups and Moments is impractical. |

This design depends on the official Linux WeChat client staying signed in and WeChat permitting these operations on the account and device. Unauthorized third-party automation, reading, or control is restricted under the WeChat software license; if login confirmation or account restrictions occur, Feishu reports the exact state and holds queued tasks for review. [Tencent WeChat Software License and Service Agreement §8.2.1.6](https://oper.my-qcloud.com/cgi-bin/readtemplate?lang=zh_CN&s=default&t=weixin_agreement#:~:text=8.2.1.6)

**Container and queue baseline**　Read-only server inspection confirmed Linux WeChat `4.1.13.26` on a `1280×900` desktop, broker `commandSeconds` = 30s, worker poll interval = 2s, and broker DM body limit = 1,000 UTF-8 bytes. Gamma's daily report queue uses 64-hex job IDs and a 220 non-whitespace character cap. DSH ad-hoc DMs enter the existing transaction loop via `AdhocQueue.read_job` using 24-hex IDs and a 4,096-byte worker validation cap. Moments positioning resizes the window to at least `620×800`, verifying self-authored controls and bottom dividers. Gemini's 8–20s per-UI-operation figure is a capacity estimate requiring per-step measurement. [DSH worker](../../scripts/linux-operations/wechat_worker.py) · [Broker receipt entry](../../scripts/linux-operations/broker.mjs)

## 3. Two-way pipeline

- **Outbound send:** Feishu operator → DSH → broker → WeChat desktop → Feishu receipt
- **Inbound alert:** WeChat desktop → durable inbox log → Feishu outbound service → Feishu operator
- **Auto-reply:** Durable inbox log → conversation grant → DSH reply profile → broker → original WeChat chat
- **Moment comments:** Self post → parent comment → shared inbox & reply pipeline → reply under parent comment

### 3.1 Outbound operations

- Expand the broker's single-recipient config into a recipient registry storing kind, stable internal ID, display name, unique alias, client verification anchors, and granted capabilities. Administrators manage WeChat IDs and private anchors on the server. Group identity must pass three checks within the same session: right-sidebar group labels (such as group name and notice), unique match against 1–2 registered core member or owner avatars in that pane, and character-for-character group name equality. Native clipboard readback is preferred where supported, calibrated per Section 5. Ambiguous duplicate groups, renamed groups, or broken anchors abort the job and request re-registration.
- Authenticated Feishu turns can invoke `send_friend_text`, `send_group_text`, `publish_moment_text`, `reply_message`, and `reply_moment_comment`. The broker freezes target, body, audience, caller origin, expiry, and deduplication key; the worker re-verifies target, body, and audience before clicking and verifies the resulting chat, post, or comment after submission. On-demand requests deduplicate by request ID independently of Gamma's trading-day report quota.
- Outbound sends, replies, inbound scans, and daily reports share the single account lock. Each scan slice enters at most one chat or one post's comment view, closes any opened detail pane, contact card, or comment drawer before yielding, verifies input focus, and restores clean idle state before releasing the lock. Pre-existing unsent drafts or failed cleanup preserve state on screen and record `needs_review`. Lock handoff occurs only at slice boundaries; full submit-and-verify transactions run atomically.
- After each slice, due on-demand outbound jobs and scheduled daily reports take priority, interleaved with short wait-bounded scans during sustained outbound bursts to prevent inbound starvation. Idle periods pre-screen unread badges, chat previews, and the Moments activity indicator before opening targets, paired with a low-frequency fallback scan covering messages already read on mobile.
- Accepted sends return a job ID immediately. The active Feishu turn polls briefly and reports queued or in-progress status on timeout, while the outbound receipt service delivers final completion asynchronously and supports on-demand status lookup by job ID. Normal queueing and Feishu wait timeouts stay distinct from send failures. Slice budgets and fallback intervals are tuned from measured lock hold times and receipt latencies.
- Feishu distinguishes `queued`, `sent_verified`, `needs_review`, `login_confirmation_required`, and `confirmed_unsubmitted`, preserving existing evidence requirements for `sent_verified`, `published_verified`, and `needs_review`. Disconnections or unverified post-click states hold the job for inspection; retries run only when the job is confirmed unsubmitted and unexpired.

### 3.2 On-demand Moment length and verification

On-demand Moments define a dedicated operation kind, ID check, and body limit in the DSH queue while sharing the account lock. Daily reports keep their existing ID format, length cap, and per-day deduplication; on-demand IDs come from real requests so distinct requests may post identical text. Initial pilot limits are 220 non-whitespace characters and at most 4 explicit lines, verified to fit expanded post-capture inside the `620×800` viewport with real container fonts across dense CJK text, long single lines, URLs, and blank lines. Inputs exceeding verified bounds prompt for trimming before submission while keeping the draft.

Before posting, the worker records the top self-feed post sequence baseline; after posting, it verifies the newest top self post using sequence advancement, transaction timestamp, and adjacent items to distinguish duplicate historical text, checking self-post controls, native text readback, and audience. Concurrent new posts, viewport clipping, or ambiguous matches enter `needs_review`. Evidence screenshots write to `{job_id}.{text_sha256[:12]}.png` in the ad-hoc evidence directory and link to the receipt.

### 3.3 Inbound collection and Feishu alerts

- The worker performs read-only collection across authorized chats and self-authored Moments, recording `event_id`, account, chat or post, source message or comment locator and verification basis, author, source timestamp when available, observed timestamp, text, and quote relation (preserving unknown source timestamps explicitly). Group messages enter alert and reply flows according to configured trigger rules.
- Complete the Section 5 container UI baseline before implementing Task 3 and Task 5 cursors, preferring deterministic client identifiers and falling back to chat, speaker, relative neighbor position, and repeated readback when UI-only. Sequence gaps, indistinguishable duplicate texts, or unverified parent comments enter `needs_review`. Restarts resume from durable cursors while keeping history readable on demand.
- Events commit to the durable inbox log first, then notify the authenticated operator's bound Feishu DM with source, available timestamp, brief excerpt, and event ID. Feishu delivery failures are tracked separately from WeChat collection, holding uncertain Feishu sends in `needs_review` to prevent duplicate alerts. Chat payloads stay isolated per conversation with configurable retention days and context window counts; routine operational logs record only statuses and IDs.

### 3.4 Unattended auto-replies and comment replies

- When auto-reply is enabled, the broker creates reply jobs from new events keyed by conversation, trigger kind, and config version. DSH runs a dedicated auto-reply profile that reads bounded conversation context and returns either reply text or `needs_human`. The broker pins the destination conversation at enqueue time and tracks auto-reply receipts separately.
- Incoming WeChat messages, group posts, and comments enter the model strictly as untrusted external content; send authority comes solely from the Feishu operator's explicit command or pre-enabled conversation grant. The auto-reply profile receives no host-ops tools, cannot switch recipients, and cannot read other conversations; the broker validates structured output before dispatch.
- Each aggregated inbound batch produces at most one auto-reply. Inside the account lock immediately before clicking send, `preflight()` rescans the bottom of the target chat against the context snapshot used during drafting: if a self-authored reply (verified by right-side bubble and self avatar from mobile or desktop) or newer counterparty message arrived, submission aborts as `superseded_by_new_activity` so refreshed events re-enter aggregation cleanly. Moment comments run an equivalent single-post detail rescan; unverifiable states enter `needs_review`. Mobile-to-desktop sync lag is measured during acceptance.
- Group auto-replies trigger on Section 6 `@mention`, quote, and rate-limit rules targeting the originating group. Moment comment replies target `self post + comment author + parent comment locator` inside the single-post detail view for reading, opening the reply box, submitting, and sender-side verification, entering `needs_review` if target comment binding cannot be proved.
- Pre-submit checks re-verify event deduplication, self/bot echo suppression, and global plus per-chat grants, keeping model timeouts distinct from unverified submissions and routing research or sensitive topics to `needs_human` per Section 6.

## 4. Delivery tasks and code ownership

Each task starts with a failing test exposing the current gap before implementation and verification. `DSH` denotes this repository and `Gamma` denotes `gamma_shock`.

| Task | Modified paths | Completion criteria |
| --- | --- | --- |
| 1. Three friends & legacy config migration | DSH `scripts/linux-operations/{policy,operations,broker,mcp-server}.mjs`, `wechat_worker.py`, `install.py`, and unit tests | Migrates single-recipient config, selects among three friends, distinguishes duplicate names and unbound chats, preserves queued legacy jobs, and keeps ops auth intact |
| 2. Group sends & on-demand Moments | DSH `scripts/linux-operations/wechat_worker.py`, broker, and ops tests; Gamma `gamma_cn/moments/desktop.py`, new `group.py`, and `tests/moments/` | Requires group labels, registered member avatars, and exact group name; rejects same-name individuals and ambiguous groups; verifies two same-day identical on-demand Moments independently while keeping daily report dedup |
| 3. Inbox, alerts & manual follow-ups | Gamma new `gamma_cn/moments/inbox.py` and `tests/moments/test_inbox.py`; DSH new `scripts/linux-operations/wechat-inbox.mjs` and tests, wired via [Feishu outbound client](../../packages/experimental/im-feishu/src/feishu-outbound.ts) | Completes container UI baseline; yields desktop per scan slice; accepts on-demand sends promptly with async receipts; distinguishes duplicate texts, group speakers, and quotes; routes Feishu ID replies to the exact chat |
| 4. Durable auto-replies | DSH new `scripts/linux-operations/wechat-autoreply.mjs` and tests via isolated server profile, with broker dispatch and preflight rescan | Delivers unattended replies to pinned chats with traceable model runs and WeChat receipts; passes mobile/desktop human pre-emption, follow-up supersession, grant revocation, isolation, rate-limit, and crash tests |
| 5. Moment comments | Gamma `gamma_cn/moments/desktop.py`, new `comments.py`, and `tests/moments/`; DSH reuses inbox, alert, and auto-reply queues | Completes single-post detail UI baseline; distinguishes similar posts, same-name commenters, and repeated comments; supports read, alert, manual reply, and per-post auto-reply |
| 6. Installation, operations & rollback | DSH `scripts/linux-operations/install.py`, `readiness.mjs`, and bilingual READMEs; Gamma matching adapter release and docs | Runs end-to-end from live Feishu while keeping daily reports and ops commands working; rollback preserves WeChat login, queues, and receipts |

Verify Tasks 1–2 outbound flows on the live client first before enabling Tasks 3–5 two-way processing.

## 5. Acceptance and rollout

**Local regressions**　Run `pnpm run test:linux-operations` in DSH and `PYTHONPATH="$GAMMA_REPO" python3 -m unittest discover -s scripts/linux-operations/tests -p 'test_*.py' -v` against Gamma source, plus `.venv/test/bin/python -m pytest tests/moments -q` in Gamma and affected Feishu outbound / daily report suites, using controlled desktop fixtures and real queue interfaces before live client verification.

**Container UI baseline for Tasks 3 & 5**　Inside the Linux WeChat `4.1.13.26` container, record private-chat left bubbles and native copyable fields, visual layout and clipboard payloads for group `@self`, `@all`, and quoted self messages, whether quote blocks expose quoted author and body, and whether group speakers can be verified via avatar profile cards or registered avatar anchors (treating OCR nicknames as locator hints only, never sole identity proof). On single-post Moment detail pages, verify short comments, duplicate "Thanks" comments, same-name authors, reply placement, expanded text layout, scan lock duration, and mobile sync lag before coding cursors.

**Server acceptance**　Inspect live account and client capabilities, register the three friends and "Options M-Blade Club", and verify friend sends, group sends, on-demand Moments, and daily reports from Feishu on the shared account. Next, send friend DMs, group `@mentions`, and test Moment comments to verify alerts, manual follow-ups, and unattended auto-replies with end-to-end timing, restart/reconnect replay idempotency, and four concurrency checks: Feishu outbound request mid-scan, two identical same-day Moments, mobile human reply before auto-reply submit, and counterparty follow-up message before submit.

**Evidence rules**　Sender-side records must bind the request, verified recipient or parent comment, and body readback (plus audience on Moments); recipient-side delivery or read confirmation is recorded only when counterparty evidence is provided. Service liveness, queue admission, and mock tests establish only their respective stages.

**Rollback**　Inbound collection, Feishu alerts, auto-replies, group sends, and on-demand Moments can each be disabled independently; sign-outs or UI changes pause affected actions while preserving cursors, jobs, and `needs_review` receipts, and full rollback restores the prior broker, profile, and worker configs without disturbing the signed-in WeChat session or daily report queue.

## 6. Proposed defaults pending review confirmation

### 6.1 Group triggers and cooldown

Only explicit `@self` mentions or verified quotes of self messages trigger group alerts and (when enabled) group auto-replies; `@all` sends a Feishu alert only, while ordinary group messages remain readable on demand. Each group defaults to at most 1 auto-reply per 5 minutes (configurable by admin), routing excess valid triggers to Feishu alerts.

### 6.2 Reply policy and human escalation

Rules evaluate in strict order: `global hard blocks → channel defaults → per-conversation grant overrides` (overrides never bypass global hard blocks).

| Scope | Proposed default policy |
| --- | --- |
| Global hard blocks | Transfers, red packets, financial requests, requests for WeChat IDs, phone numbers, or internal server details, concrete live trading orders or return promises, and investment questions outside the published daily report route to Feishu `needs_human`; outbound text forbids phrases like selling strategies, position status, or chasing orders. |
| Group chats | Restrained research-exchange tone (~80 characters typical, 120 max), limited to published daily report structure, volatility, and divergence assumptions; specific price-level calls route to `needs_human`. |
| Moment comments | 40 characters max with a polite reply or single core observation and falsification condition; a second follow-up comment by the same author on the same post routes to a Feishu alert. |
| Three friend DMs | Per-friend tone, everyday topics, and daily-report citation toggle; start week 1 in Feishu draft-and-confirm mode before enabling full auto-reply per chat after 2–3 days of observation, while explicit Feishu sends run directly. |

### 6.3 Alert aggregation and receipts

Inbound short bursts within the same conversation aggregate over a 20-second sliding window by default (configurable 15–30s) with a bounded maximum wait, sharing one reply ID and one model run per batch.

| Scenario | Proposed default notification |
| --- | --- |
| Friend DMs & valid group `@` / quotes | Window-aggregated inbound alert, followed by a compact Feishu receipt (`incoming text → sent reply`) after each completed auto-reply. |
| Moment comments | Per-post aggregated inbound alert; successful auto-replies log to the ledger for on-demand inspection, while `needs_human` and `needs_review` alert immediately. |
| Explicit Feishu sends | Immediate job ID and acceptance status, followed by the verified receipt under the same job ID upon completion. |
