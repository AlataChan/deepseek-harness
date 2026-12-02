---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-11-22-media-seedance-route

English | [中文](2026-11-22-media-seedance-route.zh.md)

## Summary

Records the API address used by each Seedance video request.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-11-22-media-seedance-route
baseline: false
changes:
  - root: "event:media/request"
    previous: "2026-10-12-fork-session-events"
    after: "97422f2bff2938b46970c76ac8a6d64afb0cf2d7fe020b6363ca106525934b20"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

The address is optional. Requests without it remain readable. Older Seedance requests use their original default address. The record stores no API key.

<a id="verification"></a>
## Verification

Desktop media tests exercised Ark task recovery and verified that changing the configured address prevents credentials from reaching the original address.

<a id="dev-note"></a>
## Dev Note

None.
