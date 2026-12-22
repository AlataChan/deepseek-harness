---
kind: upgrade-guide
description: "桌面操作与桌面协作现在统一锁定规范路径 <OCTOPUS_APP_DATA>/agent-desktop.lock，并在配置了不同的 appDataDirectory 覆盖目录时同时持有旧版覆盖锁。"
---

# 规范桌面共享锁与 appDataDirectory 覆盖兼容

[English](guide.md) | 中文

## 变更

此前在 `@deepseek-ai/dsh-experimental-desktop-operation` 中配置 `appDataDirectory` 会同时把后端状态目录与共享锁文件 `agent-desktop.lock` 移动到 `<appDataDirectory>` 下。这会导致使用不同 `appDataDirectory` 覆盖路径的 `agent-desktop`、`cua-driver` 与 `desktop-assist` 在同一台工作站上绕过互斥保护。

现在 `appDataDirectory` 仍控制各后端状态目录的位置（`<appDataDirectory>/agent-desktop` 或 `<appDataDirectory>/cua-driver`），而三种后端统一获取规范锁 `<OCTOPUS_APP_DATA>/agent-desktop.lock`。当 `appDataDirectory` 与 `OCTOPUS_APP_DATA` 不同时，锁持有者还会以非阻塞方式同时获取旧版覆盖锁 `<appDataDirectory>/agent-desktop.lock` 并将两个描述符继承给子进程，确保跨版本升级期间若旧进程仍持有覆盖锁时严格失败关闭。

## 迁移

1. 在同一台机器上运行多种桌面后端或执行跨版本升级时，请确保 `OCTOPUS_APP_DATA` 指向绝对路径且仅当前用户可访问的目录。
2. 若在 profile 配置中保留了自定义 `appDataDirectory` 覆盖项，启动新版本桌面操作或桌面协作前，请先停止仍在运行的旧版 `agent-desktop` 或 `cua-driver` 监督进程以释放旧版覆盖锁。
3. 检查共享桌面锁冲突的脚本与测试在设置了 `OCTOPUS_APP_DATA` 时应校验 `<OCTOPUS_APP_DATA>/agent-desktop.lock`，并在规范锁或不同的覆盖锁任一被占用时预期返回冲突退出码 `2`。
