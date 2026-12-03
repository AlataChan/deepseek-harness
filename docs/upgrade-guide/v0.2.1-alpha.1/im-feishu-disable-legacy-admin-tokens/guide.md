---
kind: upgrade-guide
description: "Upgrading im-feishu cloud deployment storage to schema v2 disables legacy bearer admin tokens on all privileged routes."
---

# Legacy bearer admin tokens are disabled on privileged cloud routes

English | [中文](guide.zh.md)

## Change

`CloudDeploymentStore` migrates monotonically from schema v1 to v2 and disables every legacy bearer administrator token (`dsh_adm_*`) on all privileged resident administration routes (`403 LEGACY_ADMIN_TOKEN_DISABLED`). Historical legacy token IDs and audit records remain intact for traceability without fallback or downgrade support. Privileged actions now require a live host-owned `TenantAdminRegister` grant, SSH-verified administrator proof over `octopus-ssh-admin-verify`, and a short-lived `AdminSession` held exclusively inside the OS-isolated native desktop administrator broker.

## Migration

1. Provision the host-owned per-tenant administrator register on Linux using `octopus-server-init.sh` (fresh host) or `octopus-admin-grant init` and `octopus-admin-grant grant` (existing host) with each administrator's personal SSH principal.
2. Re-enroll the first administrator device from desktop Settings → IM integrations using restricted SSH verification (hardware `sk-*` security key on macOS production builds with LocalAuthentication confirmation) and invite remaining team members without Feishu via single-use invite codes and verification codes.
3. Replace any scripted legacy bearer admin token calls with short-lived `AdminSession` exchanges verified through `octopus-ssh-admin-verify`, and confirm privileged requests fail closed when the host grant is revoked.
