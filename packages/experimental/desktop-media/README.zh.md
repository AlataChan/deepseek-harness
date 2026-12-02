---
description: "octopus_DSH 会话媒体 overlay：MiniMax 工具、media 任务生产者、会话事件与 $DSH_HOME 目录存储，FFmpeg 运行时由用户自行安装。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-experimental-desktop-media

[English](README.md) | 中文

## 概述

`desktop-media` 是会话驱动的私有桌面媒体 overlay：Host 半面注册 MiniMax 和 Seedance 媒体工具、`media` 任务生产者、会话事件/投影以及 `$DSH_HOME/media` 下的目录，Client 半面占用 composer、tool-view、sidebar-footer、overlay 与 settings-footer 孔位。DMG 不随包媒体运行时；只有用户自装的 FFmpeg 或必需编码器缺失时，合成才会失败。桌面 profile 种子会安装本包；官方 `dsh-desktop-app` 与 `PROFILE_TEMPLATES.desktop` 不点名它。

桌面「做视频」入口加载内置的短视频叙事五关和会话媒体技能。脚本和分镜使用当前会话模型。付费生成使用 MiniMax 密钥，需用户确认提案后开始。本地合成使用独立安装的媒体运行时。

## 目录

- [配置](#config)
- [阶段 1 发现](#stage-1-findings)
- [模型体验](#model-experience)
- [已知限制与延后工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="config"></a>
## Config

投影就绪时，若插件 fiber 已销毁或正在卸载，则不安装提示词、工具或恢复监听器。

在「设置 → 模型 → 火山方舟 Seedance」填写 API 密钥，或从启动环境提供 `ARK_API_KEY`。HTTPS API 地址和模型 ID 或推理接入点 ID 可独立修改，默认值为 `https://ark.cn-beijing.volces.com/api/v3` 和 `doubao-seedance-2-0-260128`。填写 `ep-…` 时，该接入点须绑定 Seedance 2.0，且密钥有权调用。保存后新请求直接使用新配置，无需重启。工具支持 4–15 秒及 480p 或 720p。付费确认显示接入目标和预估价格。已提交的任务保留原地址，更改地址后须恢复原地址才能续查旧任务。视频默认使用 MiniMax，配音和声音克隆仍由 MiniMax 提供。

```yaml
- id: desktop-media
  name: '@deepseek-ai/dsh-experimental-desktop-media'
  config:
    mediaRuntimePath: ''
    mediaRuntimeManifestPath: ''
    maxPaidCallsPerSession: 8
    maxEstimatedSpendYuan: 40
    maxClipCount: 4
    workbenchEnabled: true
    maxClipDurationSeconds: 15
    maxFileBytes: 20971520
    pollIntervalMs: 4000
    pollTimeoutMs: 600000
    videoModel: MiniMax-H3-Max
    ttsModel: speech-2.8-hd
    defaultDurationSeconds: 5
    defaultResolution: 768P
    defaultRatio: '16:9'
```

空的 `mediaRuntimePath` 回落到 `OCTOPUS_MEDIA_HOME`，再回落到 `$DSH_HOME/media/user-runtime-home`。缺少运行时不会让 companion 启动失败；二进制或必需编码器缺失时，`composeAudiovisual` 才会失败。受管文件解析到 `$DSH_HOME/media`，不使用当前工作目录或 `OCTOPUS_APP_DATA`。

macOS 安装版用户在 DMG 中双击「设置视频工具.command」。该命令使用 Homebrew 安装或登记 FFmpeg。源码用户可运行 `scripts/install-media-runtime.sh`。合成检查 `h264_videotoolbox` 和原生 `aac`。 打开已有会话后，在「作品」中选择「导入 MP4」，可将 20 MB 以内的本地成片登记到作品列表。不对用户自有二进制套用 LGPL 随包装运规则。

无论是否已打开工作区对话，均可从 **首页 → 创作能力**、**作品** 浮层或对话内的 `media_save_video_project` 卡片按项目 ID 进入统一的主窗口 **视频工作台**。新建工程会在当前工作区或首页触发创建的受管默认视频工作区下自动绑定一个在普通列表/搜索中隐藏且禁止直接归档的专属底层会话（`video-proj-<projectId>`）。在工作台内，可展开只读 **项目来源** 区域查看文案、分镜与关联素材（来源仍在权限范围内时可跳回源对话），在专属底层会话中由 `standard` Agent 生成或改写可编辑脚本与待配镜头占位（无对话模型时保留手动编辑与本地素材导入路径），在工作台内直接试听配音并按旁白时长自动生成或编辑字幕及样式预设（并与外挂 `.srt` 共存），按镜头通过绑定参数哈希与提示词哈希的审批协议及默认 `8` 次／`¥40` 会话预算发起、批准、拒绝、取消与恢复 `Image-01`／`MiniMax`／`Seedance`／`MiniMax TTS` 付费生成，支持局部替换或拖放本地素材并在更换旁白时复用未变画面的哈希缓存，区分自动保存的本地草稿与不可变正式版本并在版本冲突时保留本地草稿以便重新应用或另存副本，按镜头独立调节横屏 16:9 与竖屏 9:16 裁剪构图，以及生成可取消、与正式导出共享画面裁剪/帧率（30 fps）/字幕策略的低分辨率试看。可在 **视频工具** 标签页检测本机 Homebrew FFmpeg/ffprobe，或在配置 `mediaRuntimeManifestPath` / `OCTOPUS_MEDIA_RUNTIME_MANIFEST` 时触发带签名与 SHA-256 校验的受管安装；macOS DMG 仍不随包内置 FFmpeg，缺失 `libass` 或中文字体时自动回退独立 SRT 字幕。在 Host 配置设置 `workbenchEnabled: false` 可关闭编辑、试看与工具安装并保留既有作品播放和只读查看。

<a id="stage-1-findings"></a>
## 阶段 1 发现

- 本机 Homebrew FFmpeg 8.1.2 带 `--enable-gpl` 和 `--enable-libx264`。若嵌入，`inspectFfmpegVersionOutput` 判定不可随包装运。第一版在用户运行安装脚本后把它当作用户自有运行时。
- FFmpeg 8 在 concat 产出未使用的音轨垫时会失败。替换旁白使用 `concat=…:v=1:a=0` 并映射 `[narr]`；混音和无旁白仍使用 `a=1`。
- 无声 1 秒 640×360 片段加 0.4 秒 AAC 旁白，经 `h264_videotoolbox` 和原生 `aac` 合成 1.000 秒、10880 字节的 H.264/AAC MP4。
- `openNativePath` 没有工作区围栏，可以打开 `$DSH_HOME/media` 下的文件。媒体产物不得复用 `session.openWorkspacePath`。
- 恢复所需的活 owner 来自恢复后的 `SessionController.resolveAgent`。恢复监听 `agent/created`，并在 `ctx.jobs.start` 前确认已附加 job controller。
- 经授权的 `provider.e2e.ts`（`retry: 0`）已对 `https://api.minimax.cn` 通过：`speech-2.8-hd`／`male-qn-qingse`、MiniMax-H3-Max 5 秒 768P 16:9 文生视频，以及用合成样本克隆后的首次正式 TTS。

<a id="model-experience"></a>
## Model Experience

Indirectly, through registered media tools and a creation system-prompt section that return request identifiers rather than bytes.

#### KV Cache effect

加载 overlay 后，工具 schema 和创作 skill 段落进入系统提示。

<a id="known-limitations-and-deferred-work"></a>
## Known Limitations and Deferred Work

- **不随包 FFmpeg** — DMG 不嵌入 media-runtime；用户从安装包运行视频工具设置命令。
- **没有应用内播放** — 打开／定位只请求系统桌面。
- **另存为** — 仅在原生目录流占位存在时提供；拒绝覆盖已有目标；否则提供复制路径。
- **付费确认** — 必须有 `userQuestions`；缺失则失败关闭。
- **图生视频** — 已导入的 `png`／`jpg`／`webp` 静帧通过 `imageIds` 交给所选视频供应商；`imageMode: first_last` 需要正好两张端点帧，且不得与参考图混用。
- **目录** — `$DSH_HOME/media/catalog` 下的原子 JSON，不是 `ctx.storage.domain`。

<a id="dev-note"></a>
### 开发备注

付费调用缺少 `userQuestions` 时必须失败关闭；没有媒体运行时也不能让 companion 启动失败——失败的是 `composeAudiovisual`。目录是 `$DSH_HOME/media/catalog` 下的原子 JSON，会话事件就是所属记录，因此本包不发布 `./invariant` 伴生；`openNativePath` 有意不设工作区围栏，媒体产物不要改走 `session.openWorkspacePath`。
