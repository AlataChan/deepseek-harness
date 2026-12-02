---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-11-22-media-seedance-route

[English](2026-11-22-media-seedance-route.md) | 中文

## 概述

记录每个 Seedance 视频请求所用的 API 地址。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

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
## 兼容性

地址为可选字段。旧请求仍可读取，旧 Seedance 请求使用原默认地址。记录不写入 API 密钥。

<a id="verification"></a>
## 验证

桌面媒体测试覆盖方舟任务的恢复，并验证更改地址后不会发密钥到原地址。

<a id="dev-note"></a>
## 开发备注

无。
