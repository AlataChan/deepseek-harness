# Octopus 桌面协作 P3 阶段：三级受控动作与窗口栅栏指针控制方案

[English](2026-12-24-octopus-desktop-assistance-p3-pointer-control.md) | 中文

## 概述

**设计提案，供产品与工程评审。** [P1 阶段桌面协作](2026-12-19-octopus-desktop-assistance.zh.md)与 [P2 阶段界面动作](2026-12-23-octopus-desktop-assistance-voice-p2.zh.md)采用的纯无障碍（AX）修改保证了后台不抢焦点（`noFocusSteal: true`）与免疫弹窗劫持，但无法驱动依赖真实 DOM 输入事件的 Electron/WebView 控件，也无法操作缺少子 AX 节点的 Canvas／表格网格界面（电子表格、白板、自绘工具栏）。

若直接向模型开放无约束全屏坐标点击，不仅会丧失后台并行能力，还会引入检查至执行窗口期（TOCTOU）弹窗误点风险与 Retina 坐标偏移。P3 阶段改为在[桌面操作扩展](../../packages/experimental/desktop-operation/README.zh.md)内建立三级受控动作阶梯，同时保持高阶 `desktop-operation` MCP 预设（`cua-driver` / `agent-desktop`）不变，且全部 P3 开关在通过验收前保持默认关闭。

## 三级受控动作阶梯

| 层级 | 适用界面 | 执行与定位机制 | 焦点与用户交互约定 |
| --- | --- | --- | --- |
| 第 1 级 · 纯 AX 读写（默认） | 原生 AppKit/SwiftUI 文本框、复选框、标签页、行与白名单按钮。 | `propose_edit`（`AXUIElementSetAttributeValue`）与 `perform_ui_action`（`kAXPressAction` / `kAXSelectedAttribute`）加回读核验。 | 严格后台静默（`noFocusSteal: true`）；用户可正常在其他应用内工作。 |
| 第 2 级 · AX 矩形锚定点击与键入 | 在 AX 树中暴露节点与 `AXFrame`，但忽略纯 AX 写值或动作的 Electron、WebView 及自定义控件。 | 模型仍只传不透明 `controlRef`（零坐标参数）。由 [assist_ax.m](../../packages/experimental/desktop-operation/native-assist/core/assist_ax.m) 在动作前 `1 ms` 实时读取 `AXFrame` 中心点、核验 Z 序无遮挡后下发带标记点击／键入并回读核验。 | 仅在 DOM 焦点必需时短暂激活目标窗口；用户正在输入或移动指针时拒绝执行。 |
| 第 3 级 · 窗口栅栏前台标号点击 | 配对 `targetPid` 窗口内无子 AX 节点的 Canvas 画布、电子表格网格与自绘工具栏。 | 由 [CaptureMask.swift](../../packages/experimental/desktop-operation/native-assist/swift/CaptureMask.swift) 在单窗口脱敏裁剪图上叠加 Set-of-Marks 编号锚点／网格；模型选择 `anchorId`（禁止传全屏绝对坐标），辅助进程换算实时窗口点并通过四道点击前安全栅栏执行。 | 悬浮条显式切换为**前台托管模式**醒目横幅（「前台代操作中 · 晃动鼠标即刻停手」）；物理晃动鼠标在 `< 100 ms` 内即刻刹停。 |

## 四道点击前安全栅栏与接管规则

1. **1 ms Z 序顶层窗口与内容区栅栏。** 在第 2 级或第 3 级调用 `CGEventPost` 前 `1 ms`，实时复核 `targetPid` 与内核启动时间，确认目标点严格位于已授权窗口内容区内（排除 macOS 标题栏红黄绿按钮与缩放边框），核验 `windowBounds`、显示器缩放比例及 `revocation_seq` 与观察快照完全一致，并查询 `CGWindowListCopyWindowInfo([.optionOnScreenAboveWindow, .excludeDesktopElements], targetWindowId)` 证明该坐标上方不存在任何其他应用、通知或系统弹窗遮挡。
2. **密码学自发事件标记与 `< 100 ms` 物理接管急刹。** 为辅助进程合成的单个在途指针／键盘事件在 `kCGEventSourceUserData` 中写入单会话随机 64 位一次性标记（经 [assist_core.h](../../packages/experimental/desktop-operation/native-assist/core/assist_core.h) 声明），使 `kCGEventTapOptionListenOnly` 观察器准确区分自身单步动作与人类输入。任何物理鼠标移动、滚轮、修饰键或无有效标记的事件（`f41 == 0` 且不匹配当前在途标记）均在 `< 100 ms` 内触发 `ASSIST_INPUT_TARGET_INTERFERENCE`，先释放所有已按下的合成按键／鼠标状态再转入暂停，并丢弃待执行动作。
3. **双层敏感区域与高影响防火墙。** 点击前在目标点执行 `AXUIElementCopyElementAtPosition` 并结合锚点标签元数据复核：凡命中 `AXSecureTextField`、`AXSheet`、`AXSystemDialog`、范围外文档或任何高影响黑名单标签（`Send`、`Submit`、`Publish`、`Delete`、`Pay`、`Authorize`、`Install`、`Quit` 及对应中文文案），一律零点击返回 `requires-user-click` 并通过 `point_to_control` 高亮提示用户亲自点击。严禁使用 `DriverKit`、root `LaunchDaemon` 虚拟 HID 或私有 `SkyLight` 截屏（`sharingType = .none`）。
4. **持久化 `v4 -> v5` 动作账本与防重放闩锁。** 在 [assist-actions-store.ts](../../packages/experimental/desktop-operation/src/assist-actions-store.ts) 中按[评审持久化类型变更](../cookbook/reviewing-persistence-type-changes.zh.md)将 `DESKTOP_ASSIST_ACTIONS_VERSION` 从 `4` 单调递增至 `5`：在授权任何第 2 级或第 3 级事件前先落盘 `prepared`（`actionKind: 'edit' | 'ui_action' | 'pointer_action'`，其中 `pointer_action` 固定 `recoveryEligible: false`），要求观测到后置条件变化（AX 状态变更或有界裁剪区变化）后才签发下一次观察许可，并在结果 `unknown` 时置位 `uncertainPointerActionLatch` 严禁自动重放歧义点击。

## 密封策略与分阶段准入验收

在 [assist-config.ts](../../packages/experimental/desktop-operation/src/assist-config.ts) 的 `DesktopAssistPolicyConfig` 中新增 `axAnchoredClickEnabled`（默认 `false`）与 `canvasPointerEnabled`（默认 `false`）。两者均要求开启 `editEnabled && multiTurnEnabled` 并具备输入监控权限（`Privacy_ListenEvent`），其中 `canvasPointerEnabled` 还要求开启 `imageAssistEnabled` 并经过单会话显式前台托管确认，绝不允许从 `guide` 或后台 `edit` 静默升级。

| 子阶段 | 交付内容 | 推进条件 |
| --- | --- | --- |
| P3a · 遮挡栅栏与接管测试夹具 | 在 [benign-fixture.swift](../../packages/experimental/desktop-operation/tests/stage0/benign-fixture.swift) 中补充类 React 受控 WebView 表单、Canvas 网格目标与确定性突发弹窗遮挡注入器；实现 `1 ms` Z 序栅栏与一次性标记自发事件过滤。 | 每个中断阶段各 `100` 次突发弹窗遮挡试验保持跨窗口与非目标 PID 误点为 `0`；物理晃动鼠标在 P95 `< 100 ms` 内急刹暂停且零修饰键／鼠标按键卡死。 |
| P3b · 第 2 级 AX 矩形锚定点击与键入 | 面向白名单 Electron/WebView 应用实现基于 `controlRef` 的 `AXFrame` 中心点击与有界 `UniChar` 键入，配套完成 `v4 -> v5` `pointer_action` 账本迁移与 `uncertainPointerActionLatch`。 | 在 `WKWebView`/Electron 受控表单上连续 `30` 次无干扰试验至少 `29/30` 核验成功且误点目标为 `0`，全部高影响黑名单按钮 100% 返回 `requires-user-click`。 |
| P3c · 第 3 级前台标号点击试点 | 实现悬浮条前台托管模式醒目横幅、`CaptureMask.swift` 单窗口 Set-of-Marks 编号锚点叠加，以及在合格电子表格／Canvas fixture（测试前置数据）上的 `anchorId` 点击执行。 | 在 `1x`/`2x` Retina 屏幕及窗口移动测试中取得 `>= 28/30` 单元格／锚点命中率（对比裸坐标基线），脱敏附件敏感字段零泄露，移动物理鼠标即刻停手。 |

## 发布门禁与恢复

- **安全与安装态准入校验。** 在 [macOS 安装态检查](../../scripts/verify-desktop-operation-macos-installed.mjs)中补齐突发弹窗 Z 序拒点、物理鼠标接管延迟（P95 `<= 100 ms`）、修饰键释放清理及高影响黑名单覆写用例，同时覆盖内部临时签名与正式 Developer ID Hardened Runtime 构建。
- **持久化迁移、覆盖率与快照。** 验证 `v1 -> v5` 至 `v4 -> v5` JSON KV 迁移夹具（仅 `edit` 记录保持 `recoveryEligible: true`），维持逐文件 100% `test:coverage`，并补充覆盖第 2 级、第 3 级前台确认与 `requires-user-click` 回退的[无密钥录制会话快照](../testing.zh.md)。
- **打包体积与分支边界。** 在[安装包体积与卫生检查](../../scripts/verify-desktop-cua-hygiene.mjs)中守住 `15,000,000` 字节压缩 DMG 总增量上限，保持官方桌面外壳、桌面组合包、Companion 与 `packages/core/agent-loop` 不变，且不向[上游吸收注册表](../../scripts/upstream-intake-registry.ts)新增任何上游补丁。
- **按层级独立回退。** `canvasPointerEnabled`（第 3 级）与 `axAnchoredClickEnabled`（第 2 级）各自独立门控；关闭第 3 级可无损退回第 1/2 级且保留 `v5` 只读历史可读，两者全关即退回纯 P2 阶段 AX 行为。
