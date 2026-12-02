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

The pilot uses authenticated Feishu private pairing to verify the intended recipient of a short-lived, single-use membership invitation. Issue a revocable member/device credential. The Linux operator separately maps each permitted personal SSH key or certificate principal to its expected organization and member. Shared logins and installation keys cannot attest an approver. Every Desktop offers the same management entry.

| Action | Member | SSH-authorized cloud server administrator |
| --- | --- | --- |
| Create and test locally | Yes | Yes |
| Submit an employee revision | Every joined account can submit within its project and file access and view its outcome | Submit or explicitly approve and publish an own revision |
| Approve, activate, change audience, roll back or take offline | Request a change | Approve or perform the change within the organization |
| Use a published employee | Within its approved audience | The same audience rules govern task data and results |
| Manage people and devices | Revoke own lost device | Invite or remove members and revoke access. IT controls administrator eligibility on Linux |

Linux checks the authenticated organization, member, device and current grants for every protected request. Removing a member invalidates all of their devices. Revoking a single device leaves the others usable. The host grant-management tool guards the last administrator and provides audited recovery. Preserve Participant Room read grants. At migration, disable activation and other approval operations for all legacy bearer tokens, including old routes, until a named administrator verifies their identity.

## Restricted SSH installation

Offer installation only for an existing, reachable Linux machine with prior operator authorization. Reuse the organization's verified SSH host identity, or verify a new host through IT or the cloud provider console. Stop on a changed key. Over that verified connection, obtain the HTTPS address, necessary CA material and expiring enrollment information. Check HTTPS identity and reachability from Desktop before enrollment. Support private network access without automatically opening a public management port.

Use an operator-initiated deployment process with an authentication identity isolated from agent processes. Keep SSH private keys and deployment secrets out of the DMG, model tools, general shell environments, logs and published manifests. Deny those processes access to the signing agent, credential files and SSH control sockets at the OS level. If a client platform cannot enforce isolation, offer IT installation followed by invitation-based connection. The existing [SSH runtime](../../packages/ssh/ssh/README.md) assumes POSIX clients and a preinstalled helper. A clean host and a Windows client require separate qualification.

The server should restrict the deployment identity to an IT-approved installer with verified release artifacts, no arbitrary shell, unrestricted sudo, PTY or forwarding. Accept a short-lived SSH user certificate or a deployment public key with an expiry. Expiry blocks new authentication. Separately enforce a server-side task deadline and terminate the deployment session and its installer processes on completion or timeout while preserving the resident service. Consume a one-time deployment grant atomically, record the outcome, and require fresh authorization to retry an interrupted install. Reconcile existing service state on retry. After deployment, use a separate restricted SSH operation for administrator verification. It grants a short-lived, revocable HTTPS administration session bound to the person, device and organization. No long-lived shell is needed. Approval and rollback must check that session and the current server grant. Removing an administrator grant must invalidate issued sessions before another decision is accepted. [OpenSSH authorized key options](https://man.openbsd.org/sshd#AUTHORIZED_KEYS_FILE_FORMAT)

For administrator verification, Linux issues a short-lived, single-use nonce to an authenticated member/device over HTTPS. The Linux release includes a restricted SSH command for both IT-prepared and Desktop-installed servers. It verifies the actual SSH principal against the preconfigured member mapping and consumes the matching tenant/member/device nonce. Isolate this challenge and the resulting session in a privileged broker inaccessible to local agent processes, including same-user shells. Keep approval credentials out of the [shared local credential file](../../packages/credentials/credentials-local/README.md). Require trusted, user-present confirmation bound to the exact decision, revision and audience, including for an administrator publishing their own work. If a platform cannot enforce this, direct the approver to an isolated administrative device. On expiry, keep the request pending and prompt to reconnect through the organization's network for fresh SSH verification. Validate session lifetime in deployment configuration.

## Review a release and connect Feishu

Replace comma-separated paths with a file picker and an upload preview. Populate project, model and credential choices from the authorized Linux inventory, selecting a single compatible choice automatically. Preselect the narrowest audience and require explicit confirmation to publish organization-wide. Name any local-only capability such as Cua and show the effect of excluding it. Let the author revise or cancel before uploading. Use credential references provisioned on Linux.

On submission, store an immutable candidate with its tenant, author, project, manifest and file digests, requested audience and base online revision. Show the administrator the changes in files, tools and audience. Approval binds that exact candidate and audience. Editing them creates a new request. A rejected request returns a reason to its author and leaves the active revision intact. Linux must validate the candidate independently and recheck the base revision before activation. A duplicate approval must not activate twice. Record who requested, approved, activated or rolled back each revision and when.

Inside the same tenant writer that orders revocations, re-read the current administrator grant, device and session at the point of decision. Conditionally update a pending request once, with its audit event and activation request ID. A losing concurrent decision returns the stored result. Activation and rollback recheck authority under that writer before committing a change to the active revision. Recovery reconciles the recorded operation ID with the active revision before retrying.

After activation, show the actual delivery state, for example 「已发布，尚未接入飞书」. Offer private chat and group binding separately. An administrator authorizes the Feishu app and confirms listener ownership. Derive organization, bot and chat identifiers from the authenticated connection or verified event. For a group, verify the intended claimant, display the identified group for confirmation, and ask who can see results or approve sharing. Approval to deploy an employee and approval to share a task result in a group are separate decisions.

## How the administrator learns about requests

On 「提交云端发布」, persist one request record containing the immutable candidate reference, decision state and pending notifications before acknowledging the request ID. This needs only the [single-record write supported by storage-domain](../../packages/storage/storage-domain/README.md). A worker resumes outstanding deliveries from these records after restart. The employee page shows 「待审批」. The server-backed 「云端管理 → 待审批」 inbox shows the pending count on reconnect even without Feishu reminders. During setup offer the identified administrator a test DM.

The resident service privately messages the administrator while their laptop is closed. In the pilot the DM shows the request ID, applicant, employee, version, requested audience and the Desktop inbox path. Open Desktop and search that ID to review. The message contains no source files, credentials or authority to approve. Notify the author of the decision and report activation success or failure separately.

Configure bounded retry delays. Persist delivery attempts by request, recipient and event and show the latest outcome in the inbox. After an ambiguous external send, reconcile by provider idempotency key when supported, otherwise surface uncertain delivery. A possible duplicate reminder still refers to the same pending request. Delivery failure leaves the request pending.

## Delivery order and pilot acceptance

| Stage and owner | Required evidence |
| --- | --- |
| 1. Linux grants and Desktop enrollment | On an IT-prepared host run the shipped SSH challenge from the installed DMG. Test wrong member/device, deployment key, reused nonce, legacy token and re-verification after expiry. On the same DMG, exercise invite expiry and forwarding, device revocation, cross-tenant denial, member calls to the admin API and offline authoring. |
| 2. Approval and activation | Submit, reject, revise, approve and roll back. Race approval against rejection, and queue revocation ahead of approval or activation. Check the one recorded result, the online revision and both allowed and denied readers. Test altered files and widened audience. With an active approval session, verify that an agent process cannot use the credential or signing agent or confirm the decision. |
| 3. Optional SSH installer | Qualify on a clean Linux host with installed desktop clients. Verify host-key mismatch, signing-agent isolation from a local agent shell, expired grant, reuse after success, interruption, deadline teardown, recovery and HTTPS access after SSH closes. Reboot Linux and verify service health. |
| 4. Inbox and Feishu pilot | Restart Linux just after acknowledging a submission. Verify one pending record, delivery recovery, inbox visibility without Feishu and no redundant activation after a repeated or forwarded reminder. Close both laptops, check actual DM recipients and resume from Desktop. Rehearse an authorized private task and a group mention with the approved disclosure policy. Use synthetic data. |
