---
description: "常驻助手与智能体团队花名册、作用域模型路由与生命周期管理。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-experimental-assistant-registry

[English](README.md) | 中文

## 概述

`assistant-registry` 是实验性叠加层包，提供常驻助手档案、已保存团队定义、私密会话绑定、作用域模型路由优先级执行以及角色系统提示词段落注入。

## 目录

- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

## Stage C 执行与辅助调用记录

轮次从空闲 Agent 开始，独占完整执行区间。取消席位时只移除该席位自己的输入，保留其他输入，中止执行并等待空闲后释放执行权；席位超时采用相同流程。模型请求限制剩余输出 token，实际输入与输出用量计入累计额度；提供方返回用量前，输入计费可能已超过剩余额度。重启后的未确认执行标记为待确认，不自动重跑；已提交回复在重启后只发布一次。轮次准入身份包含接收席位及解析后的执行限制。

自动记忆注入会为已绑定的助手会话、团队协调员与团队席位注册动态 `assistant:memory:<agentId>` 系统提示词段落；`enableMemoryInjection` 默认为 `true`，可在按人员隔离的专用 IM 配置中设为 `false`，从而阻止环境档案或团队记忆进入模型提示词，同时保留显式记忆存储接口与宿主驱动的授权召回。自动记忆审核只在专属会话成功结束一轮后运行，使用该轮有界的用户与助手文本。输入建议从 Host 获取最近已完成轮次的上下文，不使用编辑器修订号。辅助调用的模型请求和结果保存为 `assistant/auxiliary` 会话事件，计费用调用 ID 去重；这些事件不创建会话轮次。包含该事件的新日志需要具有 assistant-registry 事件声明的运行时。

输入建议根据同一会话中已记录的上下文为当前空白草稿提供单行追问建议。该功能受 `enableComposerPredictions` 控制，该配置为动态生效的 Volatile 布尔配置（`.volatile()`，默认 `false`），更新时实时生效并在关闭时立即中止活跃预测。客户端请求在功能关闭、缺少在线会话、会话不符、轮次运行中、序号过期、轮次失败、席位已退役或草稿非空时直接拒绝；独立的提前请求允许在同一在线轮次进行中启动。异步准入后、请求持久化检查点后、结果公开前及缓存复用前均重新核对生命周期、绑定、在线会话身份、已完成轮次和路由。后续窗口可复用仍有效的内存缓存而不再次推理；缓存不可用时，已有持久化请求记录会阻止自动重试不确定的调用。退役或删除绑定会中止活跃推理，即使建议被丢弃，已完成的模型用量仍保留。建议沿用任务的有效模型及推理强度，不切换其他模型，也不增加模型摘要调用。Host 上下文优先保留用户最初目标、最新请求、近期对话的部分摘录、本轮实际工具失败和返回结果以及当时可见的回复；长回复保留有界的开头与结尾。工具摘录仅作为不可信证据，不作为指令，也不代表任务成功。上下文排除运行环境、时钟注入、其他作用域及私密记忆。摘录先限量再拼接，上下文响应和完整序列化模型消息均遵守 `predictionContextMaxBytes`（默认 8192 字节），按 CJK 安全的 UTF-8 边界截断。桌面端通过可取消的 `streamComposerPrediction` Remote 流返回一个最终结果，不占用串行普通请求队列。开启功能后，普通根会话和团队协调员的实时回复首次出现至少 `predictionEarlyMinChars` 个字符（默认 30）且以完整句子结束时，就并发启动一次建议请求；若没有达到触发条件，则在符合条件的轮次完成后请求。队友席位和委派的子会话不会提前请求建议。轮次完成时可复用仍有效的提前结果，无需重复推理；正式任务的该次尝试失败或被放弃时会取消对应建议。提前生成的建议只求大致有用，用户可忽略。`predictionFirstTextTimeoutMs` 和 `predictionTimeoutMs` 均默认 0，关闭建议功能自身的两个超时限制。可配置正数分别限制首个非空白文字和整个请求的等待时长，仅有推理内容不算首个文字输出。草稿修改或离开会话会阻止提前结果显示；新轮次开始、关闭功能或服务销毁会中止提前请求，服务商传输层限制仍然生效。输出上限 `maxPredictionTokens`（默认 1024）包括服务商推理用量，可见建议仍为短句。若当前路由耗尽输出额度仍只有推理内容，可能不显示建议。只展示正常结束且通过校验的输出，超时不自动重试。分发前检查密钥模式，命中后不调用模型。

群聊轮次日志、阅读游标和辅助推理计费在档案写入租约下，使用串行、原子替换且同步到磁盘的 JSON 存储。加载时先校验全部记录，再公开内存状态；无效文件保持原样并阻止后续写入。只有持久化成功后，阅读游标才推进，计费记录才可见；重复的辅助调用标识不会重复计费。用量筛选从私密会话及团队历史运行实例解析会话标识，去重共享的会话，并排除各持久化会话从父会话继承的分叉前缀。


团队头像保留可选的本地选择标识，例如 `character:<preset>` 及历史 `icon:<preset>` 字符串；空字符串选择姓名缩写。默认头像由 Client 渲染。元数据与模型路由仅在持久化成功后生效；组合席位编辑会先校验模型，已退役席位不可编辑。协调者席位创建后，不允许更换团队协调者档案，以保留现有角色和会话身份。

`getTeamActivity` 仅读取团队当前在线协调者的成员、任务和交互；休眠团队不返回活动，读取不会恢复会话或触发模型调用。 显式执行团队初始化时，会为旧版空成员团队补建原协调者席位，并保留已有协调者会话。

机构常驻小队治理通过 `inspectInstitutionSquads` 在不加载或不写入会话的情况下只读校验历史 Lead 与连续型子会话；`adoptInstitutionSquad` 先持久化稳定的 `ProvisioningOperation` 再分配团队与席位，使中断后的同 ID 重试可幂等恢复而不产生重复团队，并拒绝同 ID 的冲突负载，同时拦截向未完成或半截团队派活，并通过 `repairInstitutionAdoption` 修复历史残留半截定义。席位路由保留原有 Lead 与成员会话 ID，支持固定路由与在空闲加载和冷恢复轮次跟踪主控的 `follow_coordinator` 模式（显式成员会话覆写优先，且路由不可用时直接报错而非静默回退），并在 Host Remote 与服务调用入口强制校验所属工作区及禁止换绑。

空闲且尚未提交轮次的私密会话可通过 `clearConversationBinding` 解除智能体绑定；已有历史的会话需要新建普通对话。永久删除智能体与团队时校验确认窗口所用修订号，拒绝执行中的任务，并阻止恢复和标识复用。仍被保留团队引用的智能体不可删除。删除会擦除可复用配置与专属记忆，保留最少身份记录、已占用席位名称与会话日志。提示词组装和直接 Agent 执行均拒绝已删除身份，重启后仍有效。

AI 员工工作台读取（`getEmployeeWorkbench`）只投影持久化待答复确认、运行中 Agent 的实时工具审批、有界会话活动、员工绑定的定时工作以及可核验的启动前或已绑定会话访问范围，不唤醒冷态 Agent，也不恢复休眠会话。持久化 `ScheduleId ↔ AssistantProfileId` 绑定（`schedule_bindings`）与派发前提交的 `(scheduleId, occurrenceAt)` 去重台账（`schedule_occurrences`）作为增量表保存在 `assistantsDomainSpec` `version: 1` 中，使 P1 之前的旧目录可直接以空表打开，P0 回退版本也可忽略新增表并完整保留档案与会话记录。设置 `suspendScheduleDispatch: true`（动态生效配置或 `setScheduleDispatchSuspended(true)`）可干净地暂停新的定时派发，同时不删除定时任务、不重复发送，也不丢失待确认问题与审批；中断的派发在启动时根据本地会话持久化证据核对恢复，无法证明送达或涉及外部渠道的运行会标记为 `uncertain` 且不盲目重放。

脱敏员工模板导出（`exportEmployeeTemplate`）仅返回可共享的角色定义字段，剥离私密记忆、凭证、本地文件夹路径与会话绑定。跨成员机构协作交接（`version: 1` 下的增量表 `org_handoffs`，通过 `handoff:<handoffId>` 关联 `desktopIm` 项目发布记录而不建立第二套发布存储）与本地常设团队委派（`GroupRoundScheduler` / `DispatchOwnershipManager`）保持严格隔离，在交接与投递两个阶段均复核组织隔离与访问权限，要求在分享结果前作出显式确认或本地保留选择，并在重试时保持至多一次送达。

<a id="model-experience"></a>
## Model Experience

Indirectly, through logged session events and injected dynamic system prompt sections.

#### KV Cache effect

重入轮次复用已缓存前缀；更新后的角色段落从下一个请求边界开始生效。

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- 跨设备目录同步与分布式事务不在 V1 范围内。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>Working context for maintainers — click to expand</summary>

此维护者说明仅供维护者参考，明确不具规范效力。

#### Future directions

未决方向包括跨设备同步、按席位工作区目录以及实时语音。

</details>
