---
kind: upgrade-guide
description: "将 im-feishu 云端发布存储升级至模式 v2 后，所有特权路由均禁用旧版持有者管理员令牌。"
---

# 云端特权路由禁用旧版持有者管理员令牌

[English](guide.md) | 中文

## 变更

`CloudDeploymentStore` 从模式 v1 单调迁移至 v2，并在全部常驻特权管理路由上禁用旧版持有者管理员令牌（`dsh_adm_*`，返回 `403 LEGACY_ADMIN_TOKEN_DISABLED`）。历史旧令牌 ID 与审计记录继续保留用于追溯，不提供回退或降级支持。特权操作现要求宿主独有的实时 `TenantAdminRegister` 授权、经由 `octopus-ssh-admin-verify` 完成的 SSH 管理员验证，以及仅保存在操作系统隔离的原生桌面管理员代理中的短效 `AdminSession`。

## 迁移

1. 在 Linux 宿主上使用 `octopus-server-init.sh`（全新主机）或 `octopus-admin-grant init` 与 `octopus-admin-grant grant`（既有主机）为每位管理员的个人 SSH 主体建立每租户管理员登记册。
2. 在桌面端“设置 → IM 接入”中通过受限 SSH 验证重新注册首台管理员设备（macOS 生产构建须使用硬件 `sk-*` 安全密钥并通过 LocalAuthentication 确认），并在无需飞书的情况下通过一次性邀请码与核对码邀请其他成员。
3. 将自行脚本化的旧版持有者管理员令牌调用替换为经由 `octopus-ssh-admin-verify` 换取的短效 `AdminSession`，并确认宿主机撤销授权后特权请求会立即安全拒绝。
