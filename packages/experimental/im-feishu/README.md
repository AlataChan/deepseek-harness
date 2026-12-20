---
description: "Helper functions for Feishu IM message source minting, injective delivery key encoding, and approval context resolution."
kind: "package-library"
---

# @deepseek-ai/dsh-experimental-im-feishu

English | [中文](README.zh.md)

## Summary

`@deepseek-ai/dsh-experimental-im-feishu` provides human prompt sources, durable IM delivery storage, ingress admission and tenant runtime services. Authenticated operator messages retain `kind: user` with fresh UUID request IDs; external identities stay in the business database. Service constructors alone start no platform connections or execution processes. Explicit profile composition and deployment qualification are required before use.

Incoming message identity fields unavailable to the application may be `null`. The normalizer selects an available `open_id`, `user_id`, or `union_id`; a sender without any identity, or with a wrongly typed identity field, is rejected. App, tenant, chat and operator authorization checks remain mandatory.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## Use this package

### When to use it

Import this helper library inside Feishu IM ingress handlers or approval adapters when converting incoming platform WebSocket messages into Harness user prompt sources or handling admission for pending approvals. The root entry is a library. The separate `./runtime` and `./ingress` exports provide the isolated process plugins; they require explicit deployment configuration and must never be mounted together in one tenant process.

Desktop users configure the pinned [IM settings overlay](../desktop-im/README.md) in Settings → IM integrations. Its `./desktop` adapter reuses these delivery services in one desktop-user process with SQLite ownership; it does not provide cross-UID tenant isolation.

### Entry point

Import helper functions or isolated process plugins from their explicit entry points:

```ts
// Library helpers: prompt source minting and key encoding
import { createImPromptSource, mintImSessionRequestId } from '@deepseek-ai/dsh-experimental-im-feishu'

// Ingress plugin entry: mounts WebSocket transport and durable admission queue
import * as ingressPlugin from '@deepseek-ai/dsh-experimental-im-feishu/ingress'

// Runtime plugin entry: mounts tenant session mapping and execution service
import * as runtimePlugin from '@deepseek-ai/dsh-experimental-im-feishu/runtime'
```

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

The supplied Feishu ingress profile sets `pingTimeoutSeconds` to 15. When configured, the SDK closes a connection if no frame arrives within that interval after a ping and bounds each WebSocket handshake by `startupTimeoutMs`. Feishu supplies the ping interval and reconnect schedule.

<details>
<summary>Implementation internals — click to expand</summary>

| File | Role |
|---|---|
| [`src/card-channel.ts`](src/card-channel.ts) | Generic bound card registry, size-limited publication and callback drain on the existing desktop connection |
| [`src/types.ts`](src/types.ts) | Branded Feishu external identifiers and resolved approval context types |
| [`src/source.ts`](src/source.ts) | Option (c) user prompt source construction and injective JSON-tuple key encoding |
| [`src/storage.ts`](src/storage.ts) | Single-writer inbox/outbox and receipt domains with crash reconciliation |
| [`src/ingress.ts`](src/ingress.ts) | ACK after durable admission; separately driven dispatch and reply delivery |
| [`src/feishu-transport.ts`](src/feishu-transport.ts) | WebSocket transport with bounded startup, configurable polling, and graceful drain |
| [`src/feishu-normalizer.ts`](src/feishu-normalizer.ts) | Bidirectional frame normalization, Bearer token redaction, and Card 2.0 parsing |
| [`src/feishu-outbound.ts`](src/feishu-outbound.ts) | Origin checks, timeouts, sanitization, returned message IDs and uncertain-send classification |
| [`src/runtime-service.ts`](src/runtime-service.ts) | Tenant-owned session mapping, duplicate suppression and bounded cancellation |
| [`src/dispatch-target.ts`](src/dispatch-target.ts) | Typed `DispatchTarget` union (`agent`, `standing_team`, `flow`), standing-team roster catalog, and opt-in `groupToDm` config schema |
| [`src/dm-binding-authority.ts`](src/dm-binding-authority.ts) | Route-independent `im_private_dm_bindings` private DM binding authority with conflict-preflighted legacy migration, monotonic revisions, and route-toggle continuity |
| [`src/ingress-bootstrap.ts`](src/ingress-bootstrap.ts) | Shared WAL storage, platform transport, headless card channel, and dispatch-loop bootstrap for ingress and single-daemon gateway |
| [`src/scheduled-dispatch.ts`](src/scheduled-dispatch.ts) | Opt-in recurring `@deepseek-ai/dsh-schedule` to typed `DispatchTarget` controller with verified 1:1 DM delivery |
| [`src/group-dm-routing.ts`](src/group-dm-routing.ts) | Durable `im_group_dm_routing` dispatches and observed groups, pre-send re-verification against `im_private_dm_bindings`, bounded group notices and uncertain holds |
| [`src/first-dm-pairing.ts`](src/first-dm-pairing.ts) | Authenticated first-DM pair-only self-service pairing and durable owner-approved access requests |
| [`src/approval-context.ts`](src/approval-context.ts) | Turn-scoped native and PTC tool approval context resolution failing closed on malformed or settled calls |
| [`src/cloud-release.ts`](src/cloud-release.ts) | Versioned portable release manifest derivation, local-only capability classification, and independent desktop/Linux validation. Private instruction-only releases need no workspace folder. Format v2 stores an empty file list. Desktop generates a private guidelines document from the published seat instructions for v1 servers. Group-readable releases require approved materials and a group-readable guidelines file. |
| [`src/cloud-deployment-store.ts`](src/cloud-deployment-store.ts) | Sole-writer `im_cloud_deployment` v6 SQLite store for monotonic schema upgrades, first-device & member enrollment, SSH-verified `AdminSession` exchange, durable publication requests, designated project managers, negotiated v6 project grants, monotonic authorization sequences, CAS activation/rollback, multi-project active target pointers, delivery pinning, and guided group binding challenges |
| [`src/cloud-project-workspace.ts`](src/cloud-project-workspace.ts) | Sole-writer `im_cloud_project_workspace` v1 Linux project hub providing transactional Plan boards, actor-scoped payload-bound idempotency, resumable chunked Asset Vault versions (with authoritative `sourceAudienceScope` download propagation), verified KB reads with single-flight live readiness probes, unified disclosure and renewed-review approvals, digest-bound single-inbox handoffs with live destination checks, immediate durable asynchronous assignment receipts with race-safe cancellation, startup recovery of pre-prompt crashes (`reconcilePendingAssignments`), and idempotent replay guards rejecting changed Plan cards or retracted authorization |
| [`src/cloud-disclosure-handoff.ts`](src/cloud-disclosure-handoff.ts) | Unified five-route disclosure policy and deterministic secret, local-path, and personal-connector redaction for cross-project handoff previews and manager approvals |
| [`src/project-kb-worker.ts`](src/project-kb-worker.ts) | Confined one-shot headless `octopus-kb` worker running under Linux Landlock and `prlimit` memory limits over per-project state with parallel live readiness checks (`landlock-run --probe`, `self-test`, `runtime-check`), transactional raw deletion/supersession preserving equal-content active siblings, bounded paginated retrieval, and strict raw-citation verification |
| [`src/admin-register.ts`](src/admin-register.ts) | Host-owned per-tenant administrator register (`/etc/dsh-im/tenants/<slug>/admin-register.json`) with last-administrator protection, live SSH grant evaluation, and synchronous tenant revocation fencing |
| [`src/admin-tls.ts`](src/admin-tls.ts) | Isolated TLS 1.3 resident administration server enforcing live host administrator grants, short-lived `AdminSession` tokens, separate read-only `/v1/org/...` polling quotas (including `/v1/org/projects/disclosure/list`), and cross-UID ingress-only Feishu DM dispatch while rejecting legacy bearer tokens, participant credentials, and browser cookies |
| [`src/admin-client.ts`](src/admin-client.ts) | Certificate-pinned TLS 1.3 desktop administration client with protocol negotiation before credential exchange |
| [`src/ingress-route-state.ts`](src/ingress-route-state.ts) | Ingress-owned `im_ingress_deployment_routes` SQLite store and Unix-socket IPC coordinator for prepare/ack/commit generation transitions and crash reconciliation |

While the runtime owns an active delivery, status remains admitted even before its prompt is readable from persistence. After settlement, status comes from the receipt and correlated Session log; a recovered receipt with no matching prompt remains unknown and is never replayed automatically.

</details>

### Non-catalog types

The package defines twelve IPC, admission, and receipt types documented outside the subsystem Cordis catalog:

- [`src/types.ts`](src/types.ts):
  - `IncomingImMessage` — canonical validated incoming platform IM message payload.
  - `IngressAcceptResult` — durable ingress admission result recording the minted request ID and retry status.
- [`src/storage.ts`](src/storage.ts):
  - `OperatorBindingRecord` — authenticated operator binding record in storage managing authorization state.
  - `TenantReceiptRecord` — persisted delivery receipt record in tenant storage with execution outcomes and timestamps.
- [`src/ipc.ts`](src/ipc.ts):
  - `SubmitDeliveryRequest` — IPC request submitting an admitted delivery to the tenant runtime.
  - `SubmitDeliveryResponse` — IPC response acknowledging delivery submission status.
  - `GetDeliveryRequest` — IPC request querying runtime delivery status by delivery key with optional session ID.
  - `GetDeliveryResponse` — IPC response returning delivery state and execution result.
  - `CancelDeliveryRequest` — IPC request requesting bounded cancellation of active delivery processing.
  - `CancelDeliveryResponse` — IPC response returning cancellation outcome status (`cancelled`, `not_found`, `completed`, `failed`, or `unknown`).
  - `GetApprovalContextRequest` — Phase-2 IPC request querying approval context for a pending tool decision.
  - `GetApprovalContextResponse` — Phase-2 IPC response returning strictly null context as approval arguments are intentionally unavailable over IPC.

-----

<a id="further-exploration"></a>
## Further Exploration

- [Feature Expansion Architecture Plan](../../../.plans/feature-expansion-2026-10-24/dsh_feature_expansion_architecture_plan.md) — multi-tenant IM and isolation architecture.
- [Source Decision Record](../../../.plans/feature-expansion-2026-10-24/decision-source.md) — empirical comparison of source format options (a), (b), and (c).
- [Expansion Completion Record](../../../.plans/feature-expansion-2026-10-24/expansion-completion.md) — scoped test evidence and remaining deployment gates.

-----

<a id="model-experience"></a>
## Model Experience

### Ingress prompt source

#### What the model sees

Messages formatted with `createImPromptSource` carry `kind: 'user'` and a minted `SessionRequestId` in `rpcId`. The model observes incoming messages as standard human user prompts without platform-specific delivery identifiers or platform transport metadata.

#### Token effect

Adds the prompt message text to the conversation context without additional overhead from external delivery keys or protocol headers.

#### KV Cache effect

Appends standard user prompt tokens following the established conversation prefix, preserving cache reuse across sequential turns.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Qualification scope** — local source and installed disposable Linux checks passed independent review. Live platform delivery, production deployment, physical two-host SSH and CI execution remain separate unrun gates; see the [expansion acceptance](../../../.plans/feature-expansion-2026-10-24/expansion-completion.md). Stage 0 local interruption evidence is specified with the [deployment examples](examples/README.md#qualification).

- **Deployment remains separate** — service classes do not install systemd units, configure OS users or start profiles. Linux socket permissions and process isolation require target acceptance. The runtime waits for durable delivery cancellation and storage drain before requesting launcher exit. With the shipped `Accept=yes` socket units, an ingress disconnect ends its tenant runtime and cancels active turns; reconnect waits for that runtime to drain. An opt-in resident runtime (`resident: true` with `socketPath`, or `systemdListenFd: true`) keeps admitted work when that connection closes; explicit cancel and runtime shutdown still settle it. Runtime native modules use a private executable `TMPDIR` under tenant state.
- **Delivery uncertainty is explicit** — a delivery reserved before its receipt is submitted again with the same task and session; a receipt without a correlated logged prompt is never replayed. Unconfirmed external sends become unknown and require reconciliation or operator resolution.
- **Private assistant route** — optional `assistant` and `project` together name the expected person. A Feishu event may carry `open_id`, `user_id` and `union_id` together; admission and card callbacks match the binding's recorded identifier family, including `user_id` or `union_id` when `open_id` is also present, and a binding without a family still matches only its sender id. A missing configured family is denied. Admission also checks sender, app, tenant and chat type. A legacy six-field key still works on a runtime without that pair. `im-op:new` and `im-op:continue <taskId>` reserve the task and execution session before creating it, and the session cwd is that task's private draft. `im-op:refresh` does not open a session. A restart after the snapshot is durable and before the owner reply returns that same version from the publication and sends it only while the sender remains an owner; an incomplete snapshot is not reported. Revoke is an owner administration command, not chat text. A denied or uncertain result is not sent. An owner publishes an immutable snapshot; a new task pins the latest version and a resumed task keeps its pin. The task may read that snapshot and write its private draft. Patch, search, shell, connectors and attachment ingestion are denied. Workspace-write does not confine reads, and this pilot does not enable a subprocess reader. Ordinary checklist, status, greeting, and follow-up text is routed by the host. A model may propose one `intent:` action, and the host checks the grant, person, assistant, project, task, and audience before dispatch. An ambiguous follow-up asks with the visible task titles and creates or resumes nothing until one authorized reply selects a task. A running checklist may ask one missing fact through `ask_user_question`. The host validates that question, stores the question and the waiting task before the reply, and ends that turn without another step only while the live agent still owns that session, delivery, and pending fact. A reused tool-call id or a consumed question does not end a later turn. The task stays waiting until its own authorized answer. The platform message id is copied from the confirmed outbox. A lost runtime connection or a failed local copy leaves the send confirmed, records a bounded retry, and finishes when the runtime returns. The accepted answer and its request id are stored before the task is linked, and a restart resumes that same task. A quote of an ordinary result continues only the authorized task that produced it. A quote of a consumed or expired question does not resume that task. A quote with no matching result stays conversation. Status, the task picker, and recall are host text on the normal delivery route and do not call the model. Recall cites a bounded excerpt from an accepted fact answer or a past model reply, with the task title. It excludes unanswered requests, the current prompt, and earlier recall notes. The audience is only what this person can still read with this assistant; another person, another assistant, a revoked task, and group history stay outside it. A configured `team` block names one allowlisted roster. Ingress `projectGroup` admits that one group only when mention metadata names the bound bot. The same roster can be commissioned from the bound private chat, and that task is not sent to the group. One team task executes at a time; the next is queued without taking the model slot. A stale, incomplete, or ungranted audience suppresses the group send. Live tool approval stays out of this slice.
- **Group snapshot reads** — when a project snapshot declares group-readable files, the logged task prompt lists those approved paths for the Lead. The file tool continues to enforce the same allowlist. An explicit `新建` in a group opens a separate task while any earlier fact question stays pending.
- **Opt-in group-to-DM delivery** — when `groupToDm.enabled` is true, allowlisted group `@mention` tasks execute through a typed `DispatchTarget` (`agent`, configured `standing_team` roster `document`, `case`, or `comms` with legacy `document` default when `team.teamId` is omitted, or `flow`) and send detailed results only to the initiating requester's verified 1:1 (`p2p`) private DM binding in the route-independent `im_private_dm_bindings` authority for the exact person, tenant/app, target, and pinned binding revision. Group chat IDs (source or external) and unverified bare config rows are rejected before any detailed send via provider `p2p` membership checks or durable inbound `p2p` observations. Unpaired requesters receive deterministic refusal or bounded DM-pairing guidance without invoking the model. Stale, rotated, or revoked bindings fail closed before send; successful DM delivery atomically persists runtime confirmation and bounded group-safe status notice intent for crash-safe recovery without DM replay, while unconfirmed DM or group-notice sends remain `unknown` without auto-replay. Omitting `groupToDm` leaves the default group path unchanged. An older group request with an unknown execution outcome remains held while a later admitted task can deliver its confirmed result.
- **Opt-in recurring scheduled dispatches** — when `scheduledDispatches.enabled` is true, `im-runtime` reconciles configured recurring rules onto `@deepseek-ai/dsh-schedule` using `registerOccurrenceDispatcher`, pins the committed project snapshot version at fire time, executes the configured typed `DispatchTarget` (`agent`, configured `document`, `case`, or `comms` `standing_team` with legacy `document` default, or `flow`) once per canonical occurrence key across restarts, re-checks project grant, active non-revoked private DM binding revision from `im_private_dm_bindings`, and live provider 1:1 `p2p` membership before send, and holds ambiguous send losses in `uncertain` without auto-replay. Both `groupToDm` and `scheduledDispatches` share the single route-independent `im_private_dm_bindings` authority (distinct from ingress operator bindings in `IngressStorage`), which preflights all legacy `im_group_dm_routing.bindings` and `im_scheduled_dispatches.dm_bindings` rows for conflicts before moving or retiring any row and preserves active bindings, revisions, and revocations across route-flag toggles. Omitting `scheduledDispatches` leaves existing schedules and IM routes unchanged.
- **First-DM self-service pairing and owner access approval** — when `groupToDm.enabled` and `groupToDm.selfServicePairing` (default `true`) are enabled, an authenticated first Feishu `p2p` DM from a participant holding an active project grant (`owner` or `reader`) pairs only without executing the model, verifies live 1:1 `p2p` membership, persists both the runtime private DM binding in `im_private_dm_bindings` (via `GroupDmRouter`'s shared `PrivateDmBindingAuthority`) and the separate ingress operator binding in `IngressStorage` for subsequent DMs and allowlisted group tasks across restarts, and never overwrites an existing active pairing from another chat. Participants without a project grant receive bounded secret-free guidance without model execution and may send `申请访问` (`申请权限` / `/request-access`) to create a restart-recoverable `AccessRequestRecord` bounded by `groupToDm.accessRequestTtlMs`; only a currently authorized project `owner` may approve or deny via Feishu interactive card (`kind: 'access_request'`) or owner private-DM command (`审批通过 <requestId>` / `审批拒绝 <requestId>`), reusing `TaskAuthority.enrollReader`. Explicitly revoked pairings never reactivate on new DMs, replays, config boots, route-flag toggles, or operator changes.
- **Shared employees** — An administrator can enable direct publishing for the organization. Enrolled members can publish their own employees to independent directory entries, each backed by an immutable Linux revision. All active members can start private conversations and use their own history. Withdrawing an employee stops new turns, including in existing conversations. Disabling direct publishing allows the organization to keep using its online employees.
- **Opt-in resident cloud publishing admin plane** — when `adminTls.enabled` is true on `im-runtime`, the tenant process opens a separate TLS 1.3 administration endpoint (`im_cloud_deployment` v3) isolated from Participant Room credentials and cookies. Monotonic v1→v2 migration disables legacy bearer admin tokens on all privileged routes while keeping historical token IDs. On first connection a Linux administrator can authorize one Mac device through `sudo -n /opt/octopus/bin/octopus-first-admin`. The tenant writer checks the initial grant and the device signature and accepts one first-device claim. The enrolled device signs fresh challenges to renew administrator sessions. Setting `firstAdminBootstrapPolicy` to `hardware_required` in the host-owned register requires restricted SSH verification and disables sessions obtained through server-admin bootstrap. Organization invitations work before Feishu setup. Publication requests and notification records persist durably on Linux so pending approvals remain visible without Feishu, while verified 1:1 admin and author Feishu DM alerts execute strictly inside the separate `dsh-im-ingress` UID holding the Feishu app secret (zero secrets in the tenant runtime). Signed, digest-verified Linux release bundles ship an embedded Node 24 runtime, zero-Node private-custody bootstrapper (`octopus-ssh-deploy-bootstrap.sh`), and IT operator initializer (`octopus-server-init.sh`). Live Feishu delivery, physical FIDO2 hardware confirmation on a second host, and production-signed releases remain separate acceptance gates.
- **Direct replies in bound Feishu groups** — An administrator can bind a published employee or standing team with the `group_reply` recipient policy. Ingress checks complete, fresh membership against current grants at admission and before sending the final text to the original group. The admitted task can read only release files explicitly approved for group access. Rebinding or disabling the group route can stop queued group sends.
- **Published Feishu conversation history** — A private chat carries recent confirmed exchanges for its own sender and chat. Quoting a confirmed bot reply in a group with direct replies enabled continues that topic using exchanges delivered to the same group. If the Feishu app receives only group mentions, include an @mention with the quote. Send `开启新话题` to start fresh. History stays within the active route generation and the configured ingress prompt byte limit. Each inbound delivery keeps its own execution receipt and deduplication key.
- **Project-material retrieval, bounded attachments, private deliverables, and project publication** — Revisions enabling `enableProjectMaterialTools` expose `project_material_search` (live grant check, pinned readable snapshot allowlist, file SHA-256 verification, and line-range citations) and `save_task_deliverable` (immutable versioned `draft`, `report`, `checklist`, and `table` artifacts stored in the dedicated `im_cloud_artifacts` v1 domain, keeping `im_cloud_deployment` v5 intact). Opt-in bounded Feishu attachment ingestion transfers chunked bytes over IPC and parses PDF, DOCX, TXT/MD, XLSX, CSV/TSV, and qualified-route images inside a confined one-shot `attachment-parser-worker.js` subprocess that verifies real magic bytes and container structure before binding parsed outputs strictly to the task, owner, and audience. Enrolled devices inspect authorized tasks and pull chunked SHA-256-verified deliverables over TLS 1.3 HTTPS with live ownership/audience checks on every chunk and confirmed private-delivery gating. Private-to-group publication requests persist in `im_cloud_project_publications` v1, require verified readable-source evidence and active group-member grants, accept approval only from designated non-host project managers via Desktop native confirmation or Feishu interactive card (rejecting undesignated host administrators and granting no host-admin privilege), re-evaluate membership/grants/sources before dispatch, and hold uncertain sends for explicit reconciliation. The enrolled-device `dsh --profile octopus-cloud-cli` profile supports `tasks-list`, `task-get`, `artifacts-list`, `artifact-download`, `project-pub-request`, `project-pub-list`, and `project-pub-get` while locally rejecting project-publication approval and reconciliation verbs with `CLI_ROLE_RESTRICTED`.
- **Institution-authorized Feishu Base connectors (manifest v5)** — Single-employee manifest v5 releases support explicit, independent per-resource and per-audience grants for strictly two named operations behind the typed `FeishuBaseProvider` seam: `feishu_base_get_record` (reads one enrolled existing record with a strict configured field projection, stripping unprojected columns and recording a typed `CloudTaskConnectorRecordRef` re-verified against live grants and recipient readability across same/cross-revision continuation/recall, task and artifact reads, private-to-group publication, and scheduled execution/delivery, failing closed on revoked, missing, or unknown state) and `feishu_base_prepare_record_update` (creates a durable `prepared` single-field plain-text update intent with preview and canonical `bindingDigest` in the dedicated `im_cloud_connectors` v1 SQLite domain while keeping `im_cloud_deployment` v5 untouched). Delegated `user_access_token` or caller-scoped gateway credentials stay strictly in protected storage (`ctx.credentials` or mode-`0600` host files) and reject general app or tenant tokens. Concurrent connector mutations serialize `connectorAuthSeq`, audit numbering, CAS disablement, `prepareWrite` request coalescing, and single-PUT dispatch without holding store locks across provider I/O. Approvals bind immutably to actor, operation, target, field, value digest, and audience via single-use Ed25519 action proofs, recover interrupted `submitted` writes to durable `uncertain` across restarts, and require explicit operator reconciliation. Binary rollback via `octopus-store-recovery recover-rollback` preserves connector revocations, live disablements, monotonic sequence floors, and `uncertain`/`submitted` writes in `connector-revocations-carryforward.json` (`0600`, keeping `revocations-carryforward.json` legacy-compatible) while blocking unacknowledged pre-Phase-D downgrades when in-flight or uncertain writes exist (`--acknowledge-connector-reconciliation`). Publication diffs expose exact per-audience `connectorCapabilityDiffs` only when `includeConnectorDetails` is requested. The `octopus-cloud-cli` profile adds `capabilities-phase-d`, `connectors-list`, `connector-preview`, `connector-write-prepare`, `connector-writes-list`, `connector-write-get`, and `connector-write-execute` while locally rejecting enrollment, credential, disablement, approval, and reconciliation verbs with `CLI_ROLE_RESTRICTED`.
- **Cloud Project Workspaces, confined headless KB, and multi-project assignments (manifest v6)** — Negotiated manifest v6 adds explicit per-audience project grants (`project_plan_query`, `project_plan_mutate`, `project_kb_retrieve`, `project_kb_read`, `project_asset_pull`, `project_asset_push`) behind monotonic `im_cloud_deployment` v6 and `im_cloud_project_workspace` v1 while preserving strict v1–v5 interoperability (hiding unrepresentable v6 publications, handoffs, and renewed disclosure reviews from legacy clients unless `includeProjectDetails: true` is negotiated, and rejecting legacy reads, approval, activation, or rollback with `UNSUPPORTED_MANIFEST_VERSION`). One durable server-side authorization resolver enforces monotonic grant and membership sequences across member removal, re-enrollment, live capability disablement, downloads, and restarts, while separating designated project managers from undesignated host administrators. Transactional Plan boards, actor-scoped payload-bound idempotent mutations, resumable SHA-256-verified chunked Asset Vault uploads/downloads (with pre-rename live reauthorization and authoritative `sourceAudienceScope` propagation), and confined headless `octopus-kb` indexing/retrieval (`landlock-run` + `prlimit`, parallel live readiness probes with single-flight coalescing while preserving the default 15s `RemoteResidentAdminClient` timeout, explicit `raw`/`all` retrieval, verified `path` and `passageId` citations, transactional deletion and supersession preserving equal-content siblings, bounded search pagination, and denial of unverified `wiki/` prose and removed sources) isolate per-project state inside the signed Linux bundle. Unified disclosure rules enforce authoritative vault source-audience ceilings across all five sharing routes (including release staging, publication requests, and direct shared-employee publishing), route renewed disclosure reviews and digest-bound cross-project handoffs through the single `CloudProjectPublicationService` manager inbox with single-use Ed25519 `actionProof` confirmation and live destination, requester, and source-path re-verification, and redact credentials, private local paths, and declared personal-connector snippets. Multi-project active target pointers `(tenantId, projectCode, publishedTargetId)` isolate independent projects across supersession, withdrawal, and rollback without reviving disabled capabilities. Private single-employee and qualified standing-team (`document`, `case`, `comms`) assignments return immediate durable `running` or `admitted` receipts without blocking HTTP callers on model execution, support race-safe owner cancellation and separated read-only polling quotas, automatically launch pre-prompt crashed (`pending_admission`/`admitted`/`not_started`) assignments during startup `reconcilePendingAssignments()` while keeping mid-turn crashes fail-closed (`INTERRUPTED_IN_FLIGHT`), and reject idempotent replays with `409 ASSIGNMENT_PAYLOAD_CONFLICT` when linked Plan card definitions change (title, description, visibility, reassignment, or deletion, while allowing workflow `status` updates) or `403` when target, capability, device, or pre-removal `pinnedMembershipAuthSeq` authorization is retracted. Keyless recorded-session replay coverage under `snapshots/im/project-assignment/` exercises all six v6 project tools, immediate receipts, private-task isolation, and post-mutation transcript reconstruction through `dsh --profile headless`, `im-runtime`, and `im-model-replay`. Operator rollback via `octopus-store-recovery recover-rollback --target-schema-version 5` restores verified pre-upgrade v5 backups while carrying forward revocations, fenced project removals, and project capability disables across re-upgrade (`v5 -> v6 -> v5 -> v6`), with bounded Linux release import-check and rollback qualification observers preserving all refusal checks.
- **Limits and polling are deployment configuration** — readiness polling interval (`connectionStatusPollIntervalMs`), startup, send, and shutdown timeouts are validated config fields. Ingress bounds retained deliveries, prompt/reply bytes, message age and send attempts.
- **Fail-closed Phase 2 defaults and terminal SDK failure** — unconfigured card acceptors, stale actions, or malformed payloads fail closed with warning toasts. SDK connection exhaustion or permanent failure transitions the transport into a terminal state requiring instance re-creation.
- **Approval authority is explicit** — the default runtime exposes no approval arguments over IPC. Optional interaction brokers require exact live request identity, a current authenticated binding and a single-use durable decision; timed structured questions are delegated to another answerer or fail closed.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

Experimental library under `@deepseek-ai/dsh-experimental-*`.

</details>
