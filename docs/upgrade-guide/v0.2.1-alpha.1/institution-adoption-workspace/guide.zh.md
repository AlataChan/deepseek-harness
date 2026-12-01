---
kind: upgrade-guide
description: "机构团队的纳管与修复 RPC 调用须提供协调员绑定的已注册工作区 ID。"
---

# 机构团队的纳管与修复需要工作区 ID

[English](guide.md) | 中文

## 变更

`institution_adoption_adopt` 和 `institution_adoption_repair` 原先接受省略工作区 ID 的请求。现在须通过 `expectedWorkspaceId` 指定团队协调员绑定的已注册工作区。桌面端团队目录会传入当前选中的工作区 ID。

## 迁移

1. 如果自行调用上述 RPC 方法，将 `expectedWorkspaceId` 设为协调员会话绑定的已注册工作区 ID。
2. 从该工作区提交请求，确认团队显示为已纳管。缺少工作区 ID 或传入其他工作区 ID 时，请求会在更改绑定前失败。
