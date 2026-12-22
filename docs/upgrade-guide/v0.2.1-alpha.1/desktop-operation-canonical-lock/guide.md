---
kind: upgrade-guide
description: "Desktop operation and desktop assistance now lock canonical <OCTOPUS_APP_DATA>/agent-desktop.lock alongside any distinct appDataDirectory override lock."
---

# Canonical shared desktop lock with appDataDirectory overrides

English | [中文](guide.zh.md)

## Change

Configuring `appDataDirectory` on `@deepseek-ai/dsh-experimental-desktop-operation` previously moved both the backend state directory and the shared `agent-desktop.lock` file into `<appDataDirectory>`. That allowed `agent-desktop`, `cua-driver`, and `desktop-assist` runs with different `appDataDirectory` overrides to bypass mutual exclusion on the same workstation.

`appDataDirectory` still controls where each backend stores its state directory (`<appDataDirectory>/agent-desktop` or `<appDataDirectory>/cua-driver`), while all three backends now acquire canonical `<OCTOPUS_APP_DATA>/agent-desktop.lock`. When `appDataDirectory` points to a different directory than `OCTOPUS_APP_DATA`, the lease owner also acquires the non-blocking legacy override lock `<appDataDirectory>/agent-desktop.lock` and holds both descriptors across spawned descendants so mixed-version upgrades fail closed if an older process already owns the override lock.

## Migration

1. Ensure `OCTOPUS_APP_DATA` resolves to an absolute owner-private directory when running multiple desktop backends or upgrading across releases.
2. If you keep a custom `appDataDirectory` override in profile config, stop any running pre-upgrade `agent-desktop` or `cua-driver` supervisor before launching a new desktop operation or assistance session so the legacy override lock is free.
3. Scripts and tests that inspect shared desktop lock contention should verify `<OCTOPUS_APP_DATA>/agent-desktop.lock` when `OCTOPUS_APP_DATA` is set, and expect contention exit code `2` whenever either the canonical lock or the distinct override lock is held.
