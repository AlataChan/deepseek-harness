---
description: "使用并排查实验性 Web Agent Teams roster、共享任务板与 teammate 导航面板。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-experimental-client-ui-agent-team

[English](README.md) | 中文

## 概述

本包向 Web 会话页头添加「团队协作」入口（英文「Team」，副标 Agent Team），并在空白会话 Hero 上放三个机构常驻小队。用户检查成员名单、管理共享任务板并打开常驻队友会话；点 Hero 小队会创建或复用该队 Lead Session，并按编制把座位 spawn 一次，而不是每个话题重组一队。它通过 `ctx.remote.agentTeams` 读取权威 Team 状态，且只随实验性源码 checkout Web profile 发布；正式发布会排除它。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

在稳定 Web bundle 与 Host-side Agent Teams profile 之后，通过 [`@deepseek-ai/dsh-experimental-agent-team-profile`](../agent-team-profile/README.zh.md) 安装本包。Web Client loader 挂载 `/client` export；root Host export 不执行行为，本包也没有用户配置字段。

octopus_DSH 桌面也会从 [scripts/desktop-profile-plugins.json](../../../scripts/desktop-profile-plugins.json) seed 本包。其 `cordis.patch.yml` 是 dual-face 桌面 bundle 文档：禁用重叠的全局 continuable-child 控件，插入 Host Team service 与 tools，再插入本包以挂载 Client half。Headless 与源码 Web 仍使用 `agent-team-profile`，不走这条 seed 路径。

### 派活给机构常驻小队

首页通过 `conversation.hero.agentTeam` 显示文书组、案例组和传播部。点击小队会在当前工作区创建新的任务会话，并传递当前空白首页会话 ID，使新协调员继承实际选中的模型服务商、模型和推理强度。未选工作区时，主机会为本次任务分配独立的临时目录。从所属工作区的会话列表打开历史任务。未显式指定路线的座位默认「跟随协调员」；已保存的固定或旧版路线会保留展示，并在「编制座位」中提供单座位与全队一键恢复为「跟随协调员」，遇到不可用路线拒绝时会自动展开「编制座位」。成员详情显示下轮路线（含推理强度）及上次实际使用的路线。

### 检查并导航 roster

打开 panel 会调用 `agentTeams/view`。成员行显示名称、运行状态、模型和诊断。协作现场、成员名单、交接动态和任务负责人控件中的内置机构角色随工作台语言切换。自定义名称及任务分配使用的标识沿用已保存的值。选择健康 teammate 时，系统刷新既有直接 child catalog，并打开普通的 `{ parentSessionId, childSessionId, mode: 'continuable' }` address。History 与后续人类 prompt 继续使用稳定 addressed-subagent 会话路径；本包不会添加 Team 专用 address 字段。

协作现场把真实成员安置在青绿圆桌周围，可切换海岸、日光和夜航。三套场景共用座位和朝向桌心的人物，主桌只显示实际协调员。场景选择保存在本机。小绿鲸出现在海岸场景。点选座位可查看成员的状态、模型、职责和待处理任务。在海岸场景中，指针经过房间时，底图和前后排人物会轻微错动，指针移开后平滑回到原位。点击一个席位拉近镜头，再点一次回到全景。房间的「减弱动态」和系统的「减少动态效果」均可关闭这两种效果。宽窗口的详情位于房间右侧，窄协作舱的详情位于房间下方。座位按成员的持久 ID 分配，浏览器会话内改名、轮询和重开面板均保留位置。新成员复用空位，人数增加时扩展桌数。WebP 随 Client 包分发。常驻团队在执行前也显示席位的实际可用状态。现场与常驻团队共用 TeamTopology 和 teamRoomCopy。

房间最多显示三条最近的交互路径与简短交接记录，不展示消息正文，也不推断送达回执。面板可见时，运行中的成员以名称边框标记。海岸座位会显示处理中和完成状态。观察到任务从未完成切换为已完成时，任务所属席位的标记短暂突出。历史任务的完成标记保持静态。只有新观察到的消息边显示光点，持续 2.6 秒且不被普通刷新打断。历史消息、任务依赖与空闲成员保持静态。本地「减弱动态」及系统减少动态效果偏好会抑制运动，同时保留状态。每位成员在插画座位、成员详情、实时和常驻团队名单、交接动态中都使用同一个卡通形象。只有所有未删除任务完成且每名成员均空闲时才显示完成横幅；总结入口位于任务操作后方。

打开或主动展开协作舱时，只定位一次执行现场。轮询与手动刷新保留用户的滚动位置，确保能访问下方的任务操作与总结入口。

### 管理任务板

任务板展示 task identity、owner、blocker、readiness、提示性 write scope 与重叠 warning。用户可以通过 `agentTeams/createTask` 与 `agentTeams/updateTask` 创建、编辑、分配或取消分配、完成、重开和删除任务。每次 update 都发送当前显示的 revision，create 或 update rejection 都保留为显式 business result。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

Client export 挂载来自 [`@deepseek-ai/dsh-experimental-agent-team/remote`](../agent-team/README.zh.md) 的生成式 `ctx.remote.agentTeams` contribution，然后通过 Cordis effect 注册 locale dictionary、会话页头协作舱与 Hero 机构常驻行。Dispose plugin fiber 会移除这些 registration。

开始 create 或 update 会让更早的 refresh 失效。成功后会重新读取完整 Team view，使每个 task 的派生字段保持最新。`team-task-conflict` 结果仅在重新读取成功后显示状态陈旧提示；如果重新读取失败，则保留该错误。由于 Team service 把任务文本或 scope 编辑与 dependency 修改公开为独立 action，两者使用两个连续的 compare-and-set mutation。

| 文件 | 职责 |
|---|---|
| [`src/client/mount.ts`](src/client/mount.ts) | 生成式 Remote、locale、导航与 slot registration |
| [`src/client/InstitutionSquads.tsx`](src/client/InstitutionSquads.tsx) | Hero 常驻小队卡片 |
| [`src/client/TeamAction.tsx`](src/client/TeamAction.tsx) | Roster 与任务板交互状态 |
| [`src/client/locales.ts`](src/client/locales.ts) | 中英文 panel 文案 |
| [`src/index.ts`](src/index.ts) | 不执行行为的 Host entry |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [Agent Teams Web profile](../agent-team-profile/README.zh.md)——挂载本 Client plugin 的源码 checkout bundle。
- [Agent Teams service](../agent-team/README.zh.md)——权威 roster、task 与 Remote 行为。
- [会话 UI](../../client/ui-conversation/README.zh.md)——稳定 header slot 与 addressed-subagent 导航表层。
- [实验性包](../README.zh.md)——孵化状态与发布排除规则。

-----

<a id="model-experience"></a>
## 模型体验

无直接影响，因为该浏览器 projection 与任务控制界面不注册面向模型的输入。

#### KV Cache 影响

无直接影响；Team 工具与普通会话提交负责后续任何模型可见用途。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **Snapshot refresh**——面板打开时每 1.5 秒轮询，任务修改后也会刷新；没有实时事件订阅或消息正文时间线。
- **普通 child continuation**——导航后发送的人类消息使用稳定 addressed-subagent prompt 路径，而不是 Team peer mailbox。
- **Dock 不能 spawn**——页头协作舱仍不能创建、重命名、删除或中断 teammate。常驻座位由 Hero 机构行 provision。write scope 仍只是提示性 metadata。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>

**运行时不变式：** 不发布伴生入口。RPC 是权威来源，本包只持有一个可释放的 slot 注册。
