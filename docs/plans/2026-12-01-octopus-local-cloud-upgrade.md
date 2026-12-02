# Octopus upgrade plan for local authoring, resident IM and desktop operation

English | [中文](2026-12-01-octopus-local-cloud-upgrade.zh.md)

## First user and release decision

Create an AI employee or standing team in the local Octopus workbench, select its models and files, and test a representative task. First launch needs only local setup. After a successful trial, 「发布到云端常驻服务」 opens a wizard to connect a prepared Linux service or show the organization operator how to install one. The desktop is the authoring and administration UI. Feishu handles identity confirmation, private tasks, group mentions and decisions. A separate Linux machine owns the live routes and continues working when the desktop sleeps.

Prepare compatible desktop and Linux releases before inviting the first organization. Qualify cloud publishing and the optional Cua backend independently. Their shared requirement is a portable capability inventory that can tell a user exactly which part of a locally tested agent can run on Linux. A failed Cua qualification leaves the current macOS backend available and Windows desktop operation unavailable.

## Starting point and implementation owners

| Owner | Reuse today | Proposed work |
| --- | --- | --- |
| [Desktop IM](../../packages/experimental/desktop-im/README.md) | Settings, single-user local Feishu/DingTalk DM pairing, credential store and remote Participant Room | Add explicit admin enrollment, deployment wizard, listener transfer and authorized result import |
| [Resident IM](../../packages/experimental/im-feishu/README.md) and [deployment examples](../../packages/experimental/im-feishu/examples/README.md) | Separate ingress and tenant runtime, project grants, DM bindings, group-to-DM routing, publication decisions and snapshot reads | Add tenant-scoped management operations, deployment revisions, group binding and service health |
| [Resident rollout](2026-11-28-octopus-im-resident-agents-and-multi-person-use.md) and [desktop pairing](2026-11-30-octopus-desktop-im-entry-and-pairing.md) | Existing participant pairing and approved group audience | Preserve these checks when introducing remote administration. Start with Feishu for the resident pilot. |
| [Desktop operation](../../packages/experimental/desktop-operation/README.md) and [Cua engineering plan](2026-12-01-octopus-desktop-operation-cua-driver.md) | Named preset, per-Agent MCP subprocess and macOS lease | Qualify a second backend for local installed desktops. The linked plan owns driver stages 0–4 and packaging details. |

## 1. Freeze the desktop-to-Linux release format

Define a versioned manifest for a named agent or a standing team with stable seat IDs, responsibilities, prompts, model route references, required skills/tools and versions, project identifier, approved relative file paths, byte lengths and digests. Keep desired DM/group audience and approver references separate from active platform bindings. Credentials, conversation history, local absolute paths and local-only tools stay on their originating host. Model credentials are provisioned on Linux through a separate secret entry and referenced by ID.

Desktop preflight lists included files and unsupported dependencies by seat, including Cua, local-only data sources, FFmpeg and unavailable models. Let the author select a supported replacement or remove a dependency, then test that revision. Linux independently validates the manifest against its installed inventory, model availability, project grants, path and upload limits, and snapshot digests. Reject an unrecognized executable skill, escaping path or incompatible required version before activation. Map each supported roster explicitly to a runtime dispatch target. An unsupported custom roster must produce an actionable error until the runtime can instantiate it faithfully.

Use tenant-scoped immutable revisions and a persistent upload request ID. Stage files privately, verify the complete manifest, then activate with a compare-and-swap against the previous revision. Return the active revision when a response is lost and the same request is retried. Conflicting edits require a refresh. A failed upload leaves the previous revision serving. Each admitted run pins its revision and snapshot. Rollback activates an earlier verified revision for future runs and rechecks current grants, routes and revocations.

## 2. Prepare the resident service and enroll the first administrator

Deliver a digest-pinned Linux image, Compose entry and one documented operator command. Build on the installed resident profiles launched through dsh, preserving distinct ingress and tenant identities, socket ownership and credential access. Persist deployment records, snapshots, IM ledgers and service identity across restarts. Verify clean install, backup/restore, upgrade, disk-full failure and recovery on an independent Linux host. A Docker Desktop rehearsal covers development while its host stays awake.

At install, generate a TLS identity and an expiring single-use bootstrap secret. Deliver the endpoint and verified certificate fingerprint through a trusted operator channel. In Settings → IM → 团队常驻服务, verify the server and negotiate protocol versions and advertised capabilities before sending the bootstrap secret. Exchange it for a revocable, tenant-scoped admin credential held by the desktop credential store. Provide operator-local recovery, token rotation, rate limits and a redacted audit log. A wrong pin, expired code or unsupported protocol stops enrollment with a localized remediation.

Run a separate admin TLS listener in the tenant process. The tenant remains the sole writer of its deployment database. Seed existing profile settings as the initial revision and resolve project, roster, model routes and group policy from the active record at admission. The same transaction pins the revision for the run. For ingress-owned bindings use authenticated, idempotent commands over the permissioned local IPC channel. Stage the candidate at each owner. Ingress acknowledges durable preparation while continuing to serve the active revision. Promote with a compare-and-swap only after acknowledgement. Carry the generation on admission and retain the previous mapping until its in-flight requests settle. Revocations take effect independently of deployment rollback. Reconcile lost acknowledgements after restart by request ID. In milestone B, crash before and after acknowledgement, submit another request, and verify its pinned revision and audience.

Keep the participant TLS operations and credentials read-scoped. Give administration a separately authenticated API for stage, validate, activate, inspect, roll back and manage IM routes. Authorize each write against the tenant and project. Deployment administration, participant access and permission to publish to a group have separate grants. A local author can continue local work while the server is unavailable.

## 3. Publish and bind Feishu without double delivery

Show target service, agent/team revision, model mapping, file list, route audience and approvers before publishing. Save a verified cloud deployment with ingress disabled until credentials, ownership and binding are confirmed. Settings shows local private chat and cloud resident service as separate destinations and displays which one owns each managed App ID.

Prefer a distinct Feishu application for the pilot. For an existing local App ID, record transfer intent durably, disable local admission and cancel pairing, drain owned work, persist disabled-on-restart, and verify the listener has stopped before enabling cloud admission. On disconnect, reconcile the recorded owner and live status before restarting either listener. Reversing transfer requires confirmed cloud shutdown. An unmanaged external listener cannot be ruled out locally. Require operator confirmation or a separate App ID when ownership is uncertain.

After ownership transfer, open the cloud ingress in pairing-only mode. It may consume authenticated challenge events before a route exists. Enable task admission for a route only after the route and its grants are committed. Cancel, expiry and restart during pairing leave that route inactive.

Use verified resident DM pairing and the current per-person grant for 1:1. To bind a group, an authorized administrator starts a short-lived single-use challenge scoped to tenant, app, project, target revision and authorized platform sender. The exact bot mention and code capture the normalized chat ID, then the admin confirms group, recipient policy and named approvers in Desktop. Expiry, replay, concurrent consumption, wrong sender/chat type or revoked authority must yield no route. Group membership alone grants no project access. Deliver detailed results to the requester's verified DM and release an approved snapshot to the group only after the existing publication decision. Preserve held uncertain sends across reconnects.

## 4. Observe a cloud run and continue locally

Participant Room lists authorized tasks for the paired participant. 「拉取到本地继续处理」 selects a specific approved artifact version and a local destination. Linux reauthorizes the download at request time. Desktop verifies size and digest, rejects traversal and symlinks, then imports atomically with explicit collision handling. A cancelled import leaves no partial result. Starting local work creates a new local task with a reference to the source run and artifact version. Local edits reach Linux only through another reviewed publish.

Add a versioned artifact store and an authenticated download operation. Bind each read to person, tenant, task, artifact version and digest. Authorize private detail only against confirmed private delivery to that person and a current grant. For a group artifact require the recorded approval for those exact bytes, current grant and current group membership. Extend the existing ingress Feishu membership lookup and syncGroupAudience IPC to each bound group. Scope observations to the tenant, app and chat. Deny group reads when the observation is missing, stale or revoked. Apply the same audience rule to task titles, live projections and result text before displaying them in the room. Recheck revocation between bounded chunks and discard an incomplete local import. In milestone D a second project grantee must be unable to see or download requester-only content, including via a copied artifact ID.

## 5. Qualify Cua as an optional local backend

Keep the named desktop-operation preset's per-Agent dsh-mcp-client launch and opt-in behavior. Compare the pinned standalone CLI against the current backend on macOS arm64 and test the candidate on Windows x64. Run macOS in direct mode under supervision, measure permissions with the non-prompting MCP check, and test both text-only accessibility and image-capable model routes. Use the existing macOS agent-desktop.lock for both drivers. On Windows, demonstrate exclusive access and process-tree teardown under forced supervisor death on the installed runtime before relying on the pipe/job design.

Use the Cua plan's 15 MB compressed installer delta to select offline staging or explicit verified preparation with an offline source. Check exact release bytes, notices, signatures and absence of perception assets. Verify installed preset refresh preserves edits and supplies the selected skill, then exercise the tool catalog through the real composition and recorded-session replay. Cut over only after installed DMG and EXE evidence and publish the tool-namespace upgrade guide. Keep the macOS rollback backend for one release cycle. Local IM admission also rejects the desktop-operation preset. Cloud profiles and published manifests reject local desktop control throughout.

## Delivery sequence and pilot acceptance

| Milestone | Required evidence before promotion | Failure action |
| --- | --- | --- |
| A · Paired release specification | Shared valid and invalid fixtures across Desktop and Linux for protocol negotiation, seat mapping, local tools, model credentials, group audience and snapshot validation | Keep local trial available and display each incompatibility |
| B · Linux deployment and admin API | Fresh independent Linux host, distinct tenant/ingress privileges, persistent reboot, expired bootstrap, tenant-crossing write denied, participant write denied, concurrent publish and interrupted upload recover correctly | Keep last active revision, recover admin access at the host |
| C · Desktop publish and Feishu routes | Installed Mac and Windows clients each publish a tested local agent and exercise a supported team. Reopen after interruption, verify one managed listener, reject wrong group claimant and revoked requester, test rollback and inspect the active server revision | Disable contested route, retain deployment and audit state |
| D · First organization rehearsal | From a phone, send a private task and a group mention with the laptop off. Observe Linux execution, requester-only detail and an authorized group publication. Reopen Desktop, view as two differently authorized users, import a verified artifact, then revoke access and repeat the read | Record the last successful step, recipient and failure. Hold pilot release until the full path passes. |
| E · Local driver release, parallel to B–D | Run the Cua plan's crash, lease, accessibility, text-only, permissions, package and installed-platform checks, including a prior-install upgrade and real Windows helper teardown | Keep Cua opt-in or unavailable on the affected platform |

Record desktop build, Linux image digest, negotiated protocol, deployment and snapshot revision, platform, real recipients and observed outcome per rehearsal. Keep live customer data and credentials out of evidence.

The cloud publishing candidate passed 257 focused tests for local authoring and preflight, cloud activation and rollback, group publication permissions, and Feishu listener ownership. In the overlapping save and enable test, Desktop opened no connection for the App ID held by Cloud. Disposable Linux systemd tests used separate service accounts and synthetic Feishu I/O. Pilot qualification still requires a fresh independent Linux host, installed macOS and Windows clients, and the phone rehearsal in milestone D. Milestone E has its own platform and installer checks.
