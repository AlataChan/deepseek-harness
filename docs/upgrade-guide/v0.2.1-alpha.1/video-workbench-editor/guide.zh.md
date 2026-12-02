---
kind: upgrade-guide
description: "视频项目编辑已从「作品」浮层迁移至主窗口统一视频工作台，并新增项目专属底层会话与用户触发的 FFmpeg 校验安装。"
---

# 主窗口统一视频工作台与已校验的 FFmpeg 安装契约

[English](guide.md) | 中文

## 变更

1. **主窗口统一工作台（`main` 孔位 `video-workbench`）。** 视频项目的创建与编辑已从 **作品** 浮层（`WorksPanel`）迁出，统一在主窗口工作台完成；首页入口、**作品** 与对话内 `media_save_video_project` 卡片均按 `projectId` 收敛打开同一工程。**作品** 浮层现仅承担项目发现、后台任务与待确认状态展示及快速播放。
2. **项目专属底层会话与默认工作区。** `SessionVideoProjectRequest` 在从首页创建及按工程读取时允许省略 `workspaceId` 与 `sessionId`。新建工程会自动绑定一个在普通会话列表与搜索中隐藏（`hidden: true`）且受 `workspace/session-archive-guard`（`workspace/session-protected`）保护的专属底层会话。旧工程保留历史与导出能力，并支持通过「另存为新项目」（`duplicate`）迁移。
3. **`media_save_video_project` 输出与卡片元数据。** `media_save_video_project` 新增可选 `sourceCopy` 与 `sourceShots` 参数，工具结果返回 `{ projectId, revision, title }`，并附带 `presentationMeta`（`kind: 'project'`）供对话内工程卡片渲染。
4. **用户触发的运行时检测与校验安装。** `SessionMediaRuntimeStatus` 新增能力与安装状态字段（`source`、`subtitleMode`、`libassAvailable`、`chineseFontAvailable`、`distributionConfigured`、`installState`），`videoProject` 新增 `runtimeInstall`、`runtimeDetect` 与 `runtimeCancel` 操作；macOS 安装包仍不内置 FFmpeg/ffprobe，正式托管下载 URL 在签发审批前保持未配置。

## 迁移

1. 若原有调用从 **作品** 内嵌表单进入工程编辑，请改按 `projectId` 跳转 `video-workbench` 主窗口面板。
2. 若需解析 `media_save_video_project` 工具结果，请适配 `{ projectId, revision, title }` 输出结构。
3. 若需在本地测试受管 FFmpeg 安装候选包，可通过 Host 配置项 `mediaRuntimeManifestPath`（或环境变量 `OCTOPUS_MEDIA_RUNTIME_MANIFEST`）指向已签名的本地清单 JSON，或在工作台「视频工具」页点击检测本机 Homebrew。
