# 视频工作台阶段 0 核验记录

[English](2026-11-23-octopus-video-workbench-stage-0.md) | 中文

**状态**　部分完成。桌面内测包通过干净 macOS 的安装、导出、重启和升级核验。Seedance 2.0 的真实生成和机构公开发布仍待验收。 [集成方案](2026-11-22-octopus-video-workbench.zh.md)

## 实测结果

| 核验 | 结果 | 剩余工作 |
| --- | --- | --- |
| 本机基础导出 | macOS 26.5 arm64、Homebrew FFmpeg 8.1.2。横竖版分别为 1280×720、720×1280，均约 32 秒，H.264 VideoToolbox 与 AAC 完整解码。中文路径、独立 SRT、固定增益混音、压低配乐与响度滤镜通过。 | 普通 FFmpeg 已验证独立 SRT。本机带 libass 的 FFmpeg 已验证中文烧录与字形可读。目标环境试听仍待完成。 |
| 桌面安装包 | 修复版 Apple Silicon 内测 DMG 的校验和、应用签名与 125 项自检通过。应用资源无 FFmpeg、ffprobe 或 Chromium 可执行文件。用从 DMG 复制的应用和隔离配置验证作品提示、导入和开片请求。实际运行镜像内「设置视频工具.command」后，应用识别了已安装的用户 FFmpeg。 | 独立 macOS 15.7.7 arm64 已验证 Homebrew 缺失提示、首次启动、按需安装、离线导出与升级。公开签名和互联网下载后的 Gatekeeper 核验待完成。 |
| 国内 MiniMax | 同一按量 Key 在 `api.minimax.cn` 生成一张 Image-01 1280×720 图、一段 `speech-2.8-hd` 中文配音和一条 MiniMax-H3-Max 5 秒 768P 视频。三件产物均通过流解析和 SHA-256 记录。 | 核对账户账单、目标网络及链接到期行为。 |
| Seedance 2.0 | 北京方舟地址对 `doubao-seedance-2-0-260128` 返回 HTTP 404 `ModelNotOpen`。收到明确拒绝，无任务 ID。 | 在已开通 2.0 的方舟项目或确认指向 2.0 的接入点复测。下载、账单、取消、重启和中国大陆网络仍待验。 |
| 专业渲染与许可 | 本机 Shotcraft 模板使用 Remotion 4.0.484 生成静帧，改变主题参数后帧内容更新。完整带音频直接导出停滞。改用 Remotion 输出画面、FFmpeg 按 32 个音效提示混音，生成并完整解码 36.17 秒、960×540 的 H.264/AAC 成片。锁定版本的许可将符合条件的非营利组织列入免费许可，其他不符合免费资格的实体需要 Company License。 | 桌面按需安装、产品调用和最终持证方须有书面结论。内测包已验证认证预览、拒绝跨工作区访问及干净 macOS 的 Shotcraft 渲染。 |

四项真实接口请求的总测试上限为 ¥10，按最坏用量保守预留 ¥8.10。已成功的三项 MiniMax 调用按公开刊例估算约 ¥2.532，实际费用以账单为准。复跑同一验证目录时，四条既有预留均拒绝再次提交。 [MiniMax 刊例](https://platform.minimax.cn/docs/pricing/overview) · [方舟刊例](https://docs.volcengine.com/docs/ark/model-pricing?lang=zh) · [Remotion 4.0.484 许可](https://raw.githubusercontent.com/remotion-dev/remotion/v4.0.484/LICENSE.md)

## 复测入口

- 本地验证脚本（`scripts/verify-video-workbench-local.sh`）由 Bash 运行并接收 FFmpeg、ffprobe 的绝对路径。脚本只使用合成素材，在私有临时目录留存成片、字幕和校验值。字幕滤镜可用时额外保留有字幕和无字幕对照帧，供人工核对中文。
- 供应商验证脚本（`scripts/verify-video-workbench-providers.mjs`）支持 `--check-seedance <env-file>`，只读查询方舟任务列表。北京接口返回 HTTP 200 和空列表，鉴权通过，模型开通状态待验。 [方舟任务列表接口](https://docs.volcengine.com/docs/ark/list-video-generation-tasks-api?lang=zh)
- 确认 2.0 模型或接入点及测试额度后，用同一脚本运行 `--approve-seedance-5-yuan <env-file> <private-evidence-dir> <absolute-ffprobe>`。它为一条 5 秒、480p 视频预留 ¥5，只跑 Seedance。可用 `ARK_ENDPOINT_ID` 或 `ARK_MODEL_ID` 选择目标，用 `ARK_BASE_URL` 指定官方区域地址。保留证据目录，防止重复提交。完整批次用 `--approve-10-yuan` 单独授权。
- 媒体回归测试覆盖确认后的额度预留。各入口共享会话额度，仅在 HTTP 派发前取消时释放。
