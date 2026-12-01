---
kind: upgrade-guide
description: "Institution adoption and repair RPC calls require the registered workspace ID of the squad's coordinator."
---

# Institution adoption and repair require a workspace ID

English | [中文](guide.zh.md)

## Change

The `institution_adoption_adopt` and `institution_adoption_repair` RPC methods previously accepted requests without a workspace ID. They now require `expectedWorkspaceId` to identify the registered workspace of the squad's bound Lead. The desktop team directory supplies the selected workspace ID.

## Migration

1. In custom RPC callers, set `expectedWorkspaceId` to the registered workspace ID where the Lead session is bound.
2. Confirm the squad appears as adopted after a request from that workspace. A request with a missing or different workspace ID fails before changing the binding.
