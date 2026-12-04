---
kind: upgrade-guide
description: "Administrators select a separately supplied offline package when installing or updating a Linux server from the Mac desktop."
---

# Distribute the Linux server package separately

English | [中文](guide.zh.md)

## Change

The standard DMG previously included the Linux runtime. Administrators now receive one signed offline archive for their server architecture. Members use the same DMG and can join an existing organization with their invitation.

## Migration

1. Package maintainers run `node scripts/linux-release/build-offline-kit.mjs SIGNED_RELEASE_DIR OUTPUT_DIR` with the production tarball, manifest and signature in the input directory. Deliver the resulting `*-offline.tar` directly to the administrator.
2. In Settings → IM integrations → Connect my Linux server, check the host. When the desktop offers installation or an update, select the intact offline archive and confirm the operation on the Mac.
3. Check that the desktop reports a healthy service and displays the existing organization or offers first-device registration. A compatible service needs no archive.
