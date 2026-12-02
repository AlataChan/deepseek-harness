# Octopus cloud setup, organization roles and employee publishing

English | [中文](2026-12-02-octopus-cloud-onboarding-and-member-publishing.zh.md)

## Scope and starting point

This proposal refines the [local and cloud upgrade plan](2026-12-01-octopus-local-cloud-upgrade.md). Ship one macOS DMG with identical local authoring and testing for everyone. Once Linux is ready, every verified account in that organization can submit an employee revision. Only a server administrator authorized through SSH for this Octopus installation can approve it for an explicit audience. Linux owns the approval inbox.

The [desktop publish panel](../../packages/experimental/desktop-im/src/client/ResidentPublishPanel.tsx) exposes endpoint setup, preflight, staging, activation and group binding. The [Linux admin endpoint](../../packages/experimental/im-feishu/src/admin-tls.ts) exchanges a bootstrap secret for a revocable tenant administrator credential. The [TLS client](../../packages/experimental/im-feishu/src/admin-client.ts) checks the certificate and hostname and optionally pins the leaf fingerprint. Reuse these operations. Organization invitations, member submission, approval of an employee revision and guided SSH installation are proposed additions.

## Three entry points in one Desktop app

| Entry | Who uses it and when | Result |
| --- | --- | --- |
| Connect to an organization | A user accepts a trusted invitation for an existing service. Show the verified organization name and user identity before joining. | This device can use the organization's HTTPS service within its permissions. No Linux account is needed. |
| Install Octopus on Linux | An operator has an existing Linux host. Choose its SSH connection, confirm the target and installation details, then install or recognize the service. | The server is ready to host employees. An authorized first administrator can finish enrollment in the same wizard. Local employees stay on the desktop until published. |
| Request or confirm publication | From a tested employee or supported standing team's page, review the revision, files, cloud capabilities and audience. If disconnected, resume this draft after connecting. | A member sees the pending request. An administrator sees the active revision after approval and activation. Feishu access is configured separately. |

## Membership and permissions

The designated cloud server administrator installs and maintains the service and approves employee releases. The server explicitly designates which named SSH identities may administer this installation. A successful restricted SSH challenge binds that administrator to their verified organization account and, when available, their Feishu DM for notifications. Other Linux logins confer no approval rights. Desktop offers the same administration entry to everyone and asks for proof when used. For the pilot, use Feishu identity verification to join an organization without creating another password. Bind a short-lived, single-use invitation to its organization and intended recipient. An invitation can grant membership only. Verify the recipient through an authenticated private pairing before issuing a revocable device credential. A forwarded or replayed invitation must fail.

| Action | Member | SSH-authorized cloud server administrator |
| --- | --- | --- |
| Create and test locally | Yes | Yes |
| Submit an employee revision | Every joined account can submit within its project and file access and view its outcome | Submit or explicitly approve and publish an own revision |
| Approve, activate, change audience, roll back or take offline | Request a change | Approve or perform the change within the organization |
| Use a published employee | Within its approved audience | The same audience rules govern task data and results |
| Manage people and devices | Revoke own lost device | Invite or remove members and revoke access. IT controls administrator eligibility on Linux |

Linux must resolve the acting member and organization from authenticated credentials and check current grants on every protected request. Store stable member IDs separately from display names and device IDs. Removing a member invalidates all their devices. Revoking a device leaves the member's other devices usable. Recheck authority before activation, protect the last administrator against accidental removal, and give IT an audited host-side recovery procedure. Existing Participant Room pairings retain their read permissions. Existing administrator devices need verified migration before becoming named approvers.

## Restricted SSH installation

Offer installation only for an existing, reachable Linux machine with prior operator authorization. Reuse the organization's verified SSH host identity, or verify a new host through IT or the cloud provider console. Stop on a changed key. Over that verified connection, obtain the HTTPS address, necessary CA material and expiring enrollment information. Check HTTPS identity and reachability from Desktop before enrollment. Support private network access without automatically opening a public management port.

Use an operator-initiated deployment process with an authentication identity isolated from agent processes. Keep SSH private keys and deployment secrets out of the DMG, model tools, general shell environments, logs and published manifests. Deny those processes access to the signing agent, credential files and SSH control sockets at the OS level. If a client platform cannot enforce isolation, offer IT installation followed by invitation-based connection. The existing [SSH runtime](../../packages/ssh/ssh/README.md) assumes POSIX clients and a preinstalled helper. A clean host and a Windows client require separate qualification.

The server should restrict the deployment identity to an IT-approved installer with verified release artifacts, no arbitrary shell, unrestricted sudo, PTY or forwarding. Accept a short-lived SSH user certificate or a deployment public key with an expiry. Expiry blocks new authentication. Separately enforce a server-side task deadline and terminate the deployment session and its installer processes on completion or timeout while preserving the resident service. Consume a one-time deployment grant atomically, record the outcome, and require fresh authorization to retry an interrupted install. Reconcile existing service state on retry. After deployment, use a separate restricted SSH operation for administrator verification. It grants a short-lived, revocable HTTPS administration session bound to the person, device and organization. No long-lived shell is needed. Approval and rollback must check that session and the current server grant. Removing an administrator grant must invalidate issued sessions before another decision is accepted. [OpenSSH authorized key options](https://man.openbsd.org/sshd#AUTHORIZED_KEYS_FILE_FORMAT)

## Review a release and connect Feishu

Replace comma-separated paths with a file picker and an upload preview. Populate project, model and credential choices from the authorized Linux inventory, selecting a single compatible choice automatically. Preselect the narrowest audience and require explicit confirmation to publish organization-wide. Name any local-only capability such as Cua and show the effect of excluding it. Let the author revise or cancel before uploading. Use credential references provisioned on Linux.

On submission, store an immutable candidate with its tenant, author, project, manifest and file digests, requested audience and base online revision. Show the administrator the changes in files, tools and audience. Approval binds that exact candidate and audience. Editing them creates a new request. A rejected request returns a reason to its author and leaves the active revision intact. Linux must validate the candidate independently and recheck the base revision before activation. A duplicate approval must not activate twice. Record who requested, approved, activated or rolled back each revision and when.

After activation, show the actual delivery state, for example 「已发布，尚未接入飞书」. Offer private chat and group binding separately. An administrator authorizes the Feishu app and confirms listener ownership. Derive organization, bot and chat identifiers from the authenticated connection or verified event. For a group, verify the intended claimant, display the identified group for confirmation, and ask who can see results or approve sharing. Approval to deploy an employee and approval to share a task result in a group are separate decisions.

## How the administrator learns about requests

When a member clicks 「提交云端发布」, Linux writes the pending revision and its notification work in one transaction and returns the request ID. The employee's page shows 「待审批」. The server-backed 「云端管理 → 待审批」 inbox is available from the same Desktop, including when Feishu has never been connected. Show its pending count on reconnect. During setup, identify the first responsible administrator and offer a test DM to their verified Feishu identity.

With Feishu connected, the resident service sends a private reminder while the administrator's laptop is closed. Include the applicant, employee, version, requested audience and a link to the review, without file contents, credentials or approval tokens. Opening or forwarding the link cannot approve a release. Desktop opens the exact request and verifies administrator authority before accepting a decision. Notify the author of approval or the rejection reason, and display activation success or failure separately.

Retry failed notifications with bounded backoff, deduplicate by request, recipient and event, and show the last delivery outcome in the inbox. Notification failure leaves the request pending. If several designated administrators receive it, the first valid decision settles the request for everyone. Test with Feishu disconnected, both laptops offline after submission is acknowledged, delayed retries, a forwarded link, a revoked SSH grant and concurrent decisions.

## Delivery order and pilot acceptance

| Stage and owner | Required evidence |
| --- | --- |
| 1. Linux membership and Desktop enrollment | On two installations of the same DMG, enroll an administrator and a member. Exercise expired, forwarded and reused invites, revoked device, cross-tenant access and direct member calls to administrator endpoints. Verify denial on Linux and continued local authoring offline. |
| 2. Resident approval and desktop authoring UI | On an IT-prepared server, submit, reject, revise, approve and roll back. Exercise an edited file, a changed audience, stale approval and simultaneous activation. Verify the online revision and access from both an authorized and an excluded account. |
| 3. Optional SSH installer | Qualify on a clean Linux host with installed desktop clients. Verify host-key mismatch, signing-agent isolation from a local agent shell, expired grant, reuse after success, interruption, deadline teardown, recovery and HTTPS access after SSH closes. Reboot Linux and verify service health. |
| 4. Feishu pilot | With the laptop closed, exercise an authorized private task and a verified group mention. Check real recipients, group disclosure policy and rejection of an incorrect claimant. Record versions, role, audience and outcome with synthetic files and no secrets. |
