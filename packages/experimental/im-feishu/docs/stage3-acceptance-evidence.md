# Stage 3 Multi-Person Assistant, Widened Publication, and Grant Lifecycle Acceptance Evidence

This evidence record documents the keyless Stage 3 implementation, enrollment and revocation path, unit/integration verification, and installed Linux systemd Docker qualification performed in `im-resident-stage1` against the separate candidate artifact `/tmp/dsh-im-stage3-candidate`. Keyless verification uses synthetic Feishu HTTP/WebSocket/Card 2.0 boundaries and a deterministic synthetic LLM adapter; it does not substitute for live Feishu organization credentials, real card callback delivery, or live colleague acceptance.

## Initial Qualification Artifact and Digests

The candidate artifact was assembled separately under `/tmp/dsh-im-stage3-candidate` (leaving all live containers, credentials, git staging, and the coordinator's `/tmp/dsh-im-stage2-cold-start-fix` artifact untouched) from the rebuilt `@deepseek-ai/dsh-experimental-im-feishu` bundles plus Linux `arm64` native prerequisites compiled inside the pinned qualification image.

| Artifact / File | Digest / Metadata |
|---|---|
| Candidate artifact root | `/tmp/dsh-im-stage3-candidate` (`620` runtime packages, `29` nested dependency versions) |
| Qualification image | `dsh-im-linux-qualification-pinned:latest` (`sha256:e96506cd3a3cee9f1f4c9e389825f37dbb6fc4c2063fc8f3c7f16e34d51b85c3`, `linux/arm64`) |
| Native Landlock probe | `landlock: fully enforced` (`bin/glibc/system.node`: `f233c38235d81619f6838ddfcbb3c2917d5c5c6361fc7c27bb82481798fb1d57`, `bin/landlock-run`: `9bb769df9a8b0d08e2fa835a63c9a74be420c39c24ce477cdad3e560ce415c52`) |
| [`lib/index.js`](../lib/index.js) | `04ddfe22889316e42e08b44d07e6d5b8b800625137d226982c3899d6dc3381f1` |
| [`lib/runtime-plugin.js`](../lib/runtime-plugin.js) | `2107ca86fc014d0ad311be8f058a6cb06c0ec80f9036f622f837735935e9dade` |
| [`lib/ingress-plugin.js`](../lib/ingress-plugin.js) | `5658db0dabd620db24a536030e77e379ed6373a1393d2f0b356265ef10faab9c` |
| [`lib/desktop.js`](../lib/desktop.js) | `2d41463f55f122abdd059fccfba0ccd76548909e97e65498a85d8c6fd85d32e3` |
| [`lib/card-channel.js`](../lib/card-channel.js) | `bd931e0675a577e537ad78ce602576de76f61025596e316b60be07ff5e9abea4` |
| [`src/publication-types.ts`](../src/publication-types.ts) | `381c68795dd78637a91937f7f02d959fe88ea53d651c06330328830f7b0e6fd1` |
| [`src/publication-policy.ts`](../src/publication-policy.ts) | `aec615f9a25ffccb4ce3e3b4fd9fd5dba23bafbe7d553e413d2150fbb6aa7f24` |
| [`src/publication-storage.ts`](../src/publication-storage.ts) | `b98c4d3c51d41e9a530e59efc40075af5a226b0cdec845627bebdf8666f4421e` |
| [`src/publication-workflow.ts`](../src/publication-workflow.ts) | `910ecb2ec3de80345aef0cb7641814f88af9fb11b6ee9b86dc8619dfa9645b44` |
| [`src/publication-card.ts`](../src/publication-card.ts) | `0ec2b92b5049470719a4f02647af80ef5321c0b9ebb19c1e4f0d6cdfc66dbcf2` |
| [`src/publication-card-adapter.ts`](../src/publication-card-adapter.ts) | `9246c85519c0a405fc2803673a2cbee4104bcdaa96652aed4f8e30538cfe1e03` |
| [`src/publication-protocol.ts`](../src/publication-protocol.ts) | `66417f4e10ecc29df2af318e09cc6c73561529b754a6919b772e6ad3c3e6c211` |
| [`src/publication-runtime.ts`](../src/publication-runtime.ts) | `a34513db7ee2575dd46b8f1d9946fdb3bd304b6569416b603573997b0c580028` |
| [`src/publication-ingress.ts`](../src/publication-ingress.ts) | `145ae62eb40ff20cee8493cd6c54f789d10d46ff118b40fd760d228a0ea3c5be` |
| [`src/task-authority.ts`](../src/task-authority.ts) | `31978faa04b511834bd5a3e839b3b9d6e2cb0d6306144fd972c90995b57c5812` |
| [`examples/profiles/tenant-a-stage3/cordis.patch.yml`](../examples/profiles/tenant-a-stage3/cordis.patch.yml) | `7ae30141d949750398d68daab30b560b6c84936461609127da7c9ffdd4c97413` |
| [`examples/systemd/system/dsh-im-a-stage3.service`](../examples/systemd/system/dsh-im-a-stage3.service) | `1613b0a0bd162b0494fa6a30b00f826b1a66cc42c6430920b4be8dc28d218ffe` |
| [`examples/systemd/system/dsh-im-a-stage3.socket`](../examples/systemd/system/dsh-im-a-stage3.socket) | `ed5d7c03ca773d9e1f79f7abcf08721368b0cb95be326aa3e8ff5a717917b5a6` |
| [`tests/linux/qualify-stage3-deployment.ts`](../tests/linux/qualify-stage3-deployment.ts) | `5c6b87e65fa78ba1cffbda0d1f36840935d60bc7452aae6437781a40853400af` |

## Reviewed Two-Person Candidate

The reviewed artifact is `/tmp/dsh-im-stage3-reviewed.uIftEjxL`. The SHA-256 digests are `fd2d472e442e3d439a8e96a44a5bbabd842977472122fd68ec4a710c9a747fd8` for `runtime-plugin.js` and `61f8f6e44dc1c19e1be4d11d0a7f10ad8f276729ae056eb7070d501ccd758208` for `ingress-plugin.js`. All 23 installed systemd checks passed, including two-person widening, runtime restart recovery, and suppression when the provider reports an extra bot after approval. The keyless test output is `/tmp/dsh-im-stage3-reviewed-log.EgVcpZjt`.

## Live Acceptance

The two-person Feishu pilot passed on November 29, 2026, using the reviewed artifact in Linux on Docker Desktop. A collaborator completed a checklist using snapshot v1 in the source group and requested publication to the wider group. The manager received and approved the exact checklist in a private Feishu card. Feishu confirmed one delivery to the wider group after approval. The stored publication and its SHA-256 matched the completed source checklist, and both services stayed active with zero automatic restarts. The installed qualifier covered repeated callbacks, wrong-person approval attempts, private recall isolation, and Room access revocation.

## Implemented Stage 3 Capabilities (Strictly Opt-In)

Stage 3 mounts exclusively when `publication` is configured in the tenant runtime profile (`tenant-a-stage3`) and ingress profile (`im-ingress` overlay); omitting `publication` preserves Stage 1 and Stage 2 behavior unchanged, and IM tool approvals (`interactions`) stay disabled by default.

1. **Manager-approved widened text publication over shipped IPC (`publication_action` / `publication_action_ack`)**: `RuntimePublicationService` ([`src/publication-runtime.ts`](../src/publication-runtime.ts)) and `PublicationIngressBridge` ([`src/publication-ingress.ts`](../src/publication-ingress.ts)) connect the reviewed policy, storage, workflow, Card 2.0 builder, and callback adapter modules through `TenantIpcServer` / `TenantIpcClient`, `FeishuOutboundClient` (`uuid` idempotency keys `prm_*` and `pub_*` <= 50 chars), and `FeishuTransport` raw authenticated `card.action.trigger` forwarding.
2. **Exact immutable text/version/destination approval and fail-closed gates**: Card 2.0 approval prompts (`enable_forward: false`, `kind: 'stage3_text_publication_approval'`) are sent only to the verified manager's active private DM (`verifyManagerPrivateDm`), verify exact `summarySha256`, `resultVersion`, `sourceSnapshotVersion`, and destination, reject wrong-person/cross-group/replayed/expired callbacks, deny file widening fail-closed (`file_recipient_access_unverified`, zero cards and zero records), and recheck live paginated destination membership and source readability at both approval and send time.
3. **Durable outbox uncertainty and crash recovery**: Definite HTTP `429` rejections enter `retry_pending` and retry with the identical `pub_*` `uuid`; mid-send network drops or restart-abandoned `in_flight` sends enter `uncertain` (`reconcileStartup()` on boot) and never auto-replay across systemd restarts until explicit owner/manager reconciliation (`im-op:reconcile-publication` / `im-op:reconcile-prompt`).
4. **Multi-person DM isolation and child-agent confinement**: `TaskAuthority.routeFor(person)` isolates private DM sessions, tasks, and private recall per verified `personKey` on the shared named assistant (`assistant-a`) with `enableMemoryInjection: false`; `decideTaskTool` and `tools/pre-execute` confine standing-team child seats (`team-seat`) to approved group-readable snapshot files and their own task draft directory while blocking `ask_user_question`, `bash`, private DM files, and sibling drafts.
5. **Stage 2-to-Stage 3 enrollment, sole-owner protection, and owner admin lifecycle**: `TaskAuthority.open(..., { reconcileConfiguredGrants: Boolean(config.publication) })` reconciles newly configured or config-removed readers into an existing Stage 2 `u_im_tenant_task_grants` row on boot without touching SQLite internals, preserves owner-issued reader revocations (`revokedReaders`, backward-compatible `.default([])` schema) across restarts, and forbids revoking the sole remaining project owner (`sole-owner`). Verified project owners in private DM can also manage grants live via `im-op:enroll <open_id>`, `im-op:revoke <open_id>`, `im-op:restore <open_id>`, and `im-op:grants` without deleting retained sessions; read-time checks in `TaskAuthority`, `TenantRuntimeService`, `TeamExecution.readRoom`, and `RuntimePublicationService` observe changes immediately.

## Keyless Verification Ledger

| Check | Command | Result |
|---|---|---|
| TypeScript check | `./node_modules/.bin/tsc -b packages/experimental/im-feishu/tsconfig.check.json` | Passed (0 errors) |
| Stage 3 lint | `./node_modules/.bin/tsx scripts/run-oxlint.ts packages/experimental/im-feishu/src/publication-*.ts packages/experimental/im-feishu/tests/publication-*.spec.ts packages/experimental/im-feishu/tests/stage3-integration.spec.ts packages/experimental/im-feishu/tests/linux/qualify-stage3-deployment.ts` | Passed (0 warnings, 0 errors) |
| Full unit & integration suite (Stage 1 + 2 + 3) | `./node_modules/.bin/vitest run packages/experimental/im-feishu/tests/ packages/experimental/im-dingtalk/tests/ packages/experimental/assistant-registry/tests/memory-injection.spec.ts` | Passed (`49/49` files, `419/419` tests in `8.32s`) |
| Core publication module coverage | `./node_modules/.bin/vitest run packages/experimental/im-feishu/tests/publication-workflow.spec.ts packages/experimental/im-feishu/tests/publication-card-adapter.spec.ts --coverage --coverage.include="packages/experimental/im-feishu/src/publication-{types,policy,storage,workflow,card,card-adapter}.ts"` | Passed (`20/20` tests; `100%` statements, branches, functions, and lines on all 6 files) |
| Export JSDoc & no-unknown-casts gates | `./node_modules/.bin/tsx scripts/verify-export-jsdoc.ts` and `scripts/verify-no-unknown-casts.ts` | Passed (0 missing export JSDoc; 0 new `unknown` casts) |
| Markdown cross-links & whitespace | `./node_modules/.bin/tsx scripts/verify-md-links.ts` and `git diff --check` | Passed (all relative links valid, zero trailing-whitespace issues) |
| Installed Linux systemd Stage 2 regression on `/tmp/dsh-im-stage3-candidate` | `./node_modules/.bin/tsx --tsconfig tsconfig.base.json packages/experimental/im-feishu/tests/linux/qualify-stage2-deployment.ts desktop-linux dsh-im-linux-qualification-pinned:latest /tmp/dsh-im-stage3-candidate` | Passed (`23/23` checks, `9` sent replies, `5` team tasks, `12` deliveries, `9` receipts, `41` LLM events) |
| Installed Linux systemd Stage 3 qualification on `/tmp/dsh-im-stage3-candidate` | `./node_modules/.bin/tsx --tsconfig tsconfig.base.json packages/experimental/im-feishu/tests/linux/qualify-stage3-deployment.ts desktop-linux dsh-im-linux-qualification-pinned:latest /tmp/dsh-im-stage3-candidate` | Passed (`21/21` checks, `7` team tasks, `7` publications: `3` sent / `2` suppressed / `2` held pending approval on pre-approval refusal, `26` deliveries, `12` receipts, `49` LLM calls) |

## Installed Linux Systemd Stage 3 Metrics

Measured inside disposable `linux/arm64` systemd (`dsh-im-a-stage3.service` + `dsh-im-a-stage3.socket` + `dsh-im-ingress.service`, real Unix-socket IPC, real TLS 1.3 `ParticipantRoomTlsServer`, `maxActiveDeliveries: 1`, `providerRequestLimit: 1`):

| Metric | Measured Value |
|---|---|
| `im-op:refresh` snapshot `v1` publish | `154 ms` |
| Standing-team group task with 6-step child-seat escape probe | `457 ms` |
| `im-op:publish` to Manager A private DM Card 2.0 prompt | `153 ms` |
| Manager A Card 2.0 approve callback to widened group text send | `101 ms` |
| Durable SQLite `sentAt - approvedAt` dispatch latencies (`3` sent publications: direct happy path, `429` retry, and post-systemd-restart operator reconciliation) | `60 ms`, `115 ms`, `1945 ms` |
| Duplicate sends across callback replay, `429` retry, and mid-send drop + full tenant/ingress systemd restart | `0` |
| Cross-person private DM recall leaks, profile memory canary leaks, or unapproved file/seat reads | `0` |

## Account-Binding Constraints and Stage 2-to-Stage 3 Upgrade Feasibility

The pilot uses two consenting people. Manager A is the sole project owner and designated approver. Collaborator B requests work and publication. B needs an active project reader grant and a verified private Feishu binding in both `DSH_IM_OPERATOR_BINDINGS` and `team.participantChats`. Manager A needs an active private binding matching `publication.managerDmChats`. Verify that both principals belong to the configured app and organization.

Use `im-op:revoke <open_id>` and `im-op:restore <open_id>` from the owner's private chat to exercise reversible project access. The project grant controls retained tasks and Room reads. Ingress binding revocation is a separate administrator action.

## Live Deployment Prerequisites

- Use the qualified Linux systemd profiles with separate ingress and tenant UIDs, the protected Unix socket, and the existing private credential files. Mount only the synthetic project material read-only.
- Enable the same Feishu app in each designated internal group. Publish the long-connection subscriptions for `im.message.receive_v1` and `card.action.trigger`. The app needs message and bot permissions, `im:chat.members:read`, and `im:chat:readonly` or `im:chat` to inspect group metadata. Check both the group info and the app membership endpoint using the pilot token before cutover.
- Configure the Stage 3 profiles with the source group, the exact wider destination, the two private bindings, and the manager grant and approval chat. Use `enableMemoryInjection: false` and the group-readable source allowlist. Leave ordinary IM tool approvals disabled.

## Two-Person Live Pilot

1. Put Collaborator B and the pilot bot in `GroupCore`. Put Manager A, Collaborator B, and the same bot in `GroupWider`. Verify both group audiences before starting.
2. Have Manager A refresh the source snapshot and check `im-op:grants`. Give the two people distinct synthetic facts in private chat. Confirm that each person recalls only their own fact.
3. Have B mention the bot in `GroupCore` and request the checklist. Check the citations and saved result. B requests widening with `im-op:publish <taskId> <destinationChatId>`. A approves the exact text and destination in the private Feishu card. Verify one confirmed copy in `GroupWider` and zero duplicates on a repeated click.
4. Pair B's Room. Have A revoke B's project grant and verify denial in the Room and in private recall. The grant can be restored with `im-op:restore <open_id>`. Run wrong-person, third-party bot, and uncertain delivery controls with the keyless qualifier.

## Candid Product Gaps and Known Limitations

1. The Stage 3 audience check combines paginated human membership, internal group metadata, the app-bot count, and authenticated membership of the pilot app. Feishu's reported count covers app bots. Qualify both real groups and keep the pilot groups free of other integrations.
2. **File widening intentionally unshipped**: `im-op:publish-file` fails closed with `file_recipient_access_unverified` and creates zero approval cards until separate per-recipient file-access verification and audited transfer storage are implemented.
3. **Per-person browser result links and remote write controls deferred**: Multi-person desktop visibility remains bounded to the read-only TLS 1.3 Participant Room per the Stage 3 plan; per-person browser links and desktop remote control are deferred.
4. **IM tool approvals stay OFF by default**: Default Stage 3 profiles omit `interactions`, failing closed on tool approval callbacks. Separate opt-in tool approvals exist (`TenantApprovalBroker` + `InteractionIngress`), but live IM PTC/tool approval workflows remain separately gated and require dedicated actor/task/callId qualification before enabling in multi-person groups.
5. **Ingress `OperatorBindingRecord` revocation vs project grant revocation**: `im-op:revoke` revokes the member's project grant (blocking Room, group/DM tasks, clarifications, and widened publication sends while keeping restoration possible via `im-op:restore`), whereas removing the person from Feishu chats or revoking their ingress `OperatorBindingRecord` in `/etc/dsh-im/ingress.env` remains an administrator operation (and ingress binding revocation is intentionally one-way for the same `(appId, tenantId, dmChatId, open_id)` tuple).
6. **Pre-existing non-Stage-3 repository state in `im-resident-stage1`**: `scripts/persistence-changes.ts --check` reports `docs/persistence-schema.json` stale from existing uncommitted Stage 2/3 experimental tables, and `snapshots/im/private-clarification/system-prompt.expected.md` has a pre-existing line-wrap issue; neither was modified outside Stage 3 scope.
