---
kind: upgrade-guide
description: "管理员通过 Mac 桌面安装或更新 Linux 云服务时选择单独提供的离线包。"
---

# 单独分发 Linux 云服务离线包

[English](guide.md) | 中文

## 变更

标准 DMG 原先内置 Linux 运行时。现在管理员按服务器架构领取一个签名离线包。普通成员使用同一个 DMG，通过邀请加入已有组织。

## 迁移

1. 打包人员将生产发行包、发行清单和签名放在输入目录，运行 `node scripts/linux-release/build-offline-kit.mjs SIGNED_RELEASE_DIR OUTPUT_DIR`，将生成的 `*-offline.tar` 直接交给管理员。
2. 在「设置 → IM 接入 → 连接我的 Linux 服务器」检查主机。出现安装或更新提示时，选择完整离线包，在 Mac 上确认操作。
3. 检查桌面是否显示服务运行正常以及已有组织或首台设备登记入口。兼容版本可以直接连接。
