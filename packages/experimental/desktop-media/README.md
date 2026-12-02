---
description: "octopus_DSH conversation-media overlay: MiniMax tools, a media job producer, session events, and $DSH_HOME catalogue storage, with a user-installed FFmpeg runtime."
kind: "package-bundle"
---

# @deepseek-ai/dsh-experimental-desktop-media

English | [中文](README.zh.md)

## Summary

`desktop-media` is the private desktop overlay for conversation-driven media: the Host half registers MiniMax and Seedance media tools, a `media` job producer, session events/projection, and catalogues under `$DSH_HOME/media`, while the Client half occupies the composer, tool-view, sidebar-footer, overlay, and settings-footer slots. No media runtime is bundled; composition fails only when the user-installed FFmpeg or a required encoder is absent. The desktop profile seed installs it; official `dsh-desktop-app` and `PROFILE_TEMPLATES.desktop` do not name it.

The desktop **Make video** entry loads the bundled short-video story gates and conversation media skills. Script and storyboard planning use the conversation model. Paid video generation uses a MiniMax key and starts after the user approves the proposal. Local composition uses the separately installed media runtime.

## Table of Contents

- [Config](#config)
- [Stage 1 findings](#stage-1-findings)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="config"></a>
## Config

Projection-ready startup installs no prompt, tools, or recovery listener if the plugin fiber is disposed or unloading.

To use Seedance 2.0, open Settings → Models → Volcengine Ark Seedance. Store the API key there or supply `ARK_API_KEY` in the launch environment. Edit the HTTPS API address and model or inference endpoint ID independently. The defaults are `https://ark.cn-beijing.volces.com/api/v3` and `doubao-seedance-2-0-260128`. An `ep-…` endpoint must serve Seedance 2.0 and be accessible to the configured key. Updates apply to new requests without restarting. The tool accepts 4–15 seconds at 480p or 720p. The approval shows the target and estimated price. A submitted job retains its address. To recover it after changing addresses, restore its original address first. MiniMax is the default for video and handles narration and voice cloning.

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

Empty `mediaRuntimePath` falls through to `OCTOPUS_MEDIA_HOME`, then `$DSH_HOME/media/user-runtime-home`. Missing runtime does not fail companion boot; `composeAudiovisual` fails when binaries or required encoders are absent. Managed files resolve to `$DSH_HOME/media`, never cwd or `OCTOPUS_APP_DATA`.

On macOS, double-click `设置视频工具.command` in the DMG to install or register FFmpeg through Homebrew. From a source checkout, run `scripts/install-media-runtime.sh`. Composition checks `h264_videotoolbox` and native `aac`. From an active session, open Works and choose Import MP4 to add a local export of up to 20 MB to its catalogue. It does not apply the LGPL shipping rule to a user-owned binary.

With or without an open workspace conversation, open the unified **Video Workbench** from **Home → Capabilities**, **Works**, or a `media_save_video_project` conversation card. Each new project binds a dedicated, hidden, archive-protected backing session (`video-proj-<projectId>`) under its workspace or an app-managed default video workspace when launched from Home. Inside the workbench, inspect the collapsible read-only **Project Source** panel (copy, shot notes, asset links, and source-conversation jump when accessible), draft or refine script and shot placeholders with the `standard` Agent in that backing session (retaining editable copy and local import paths when no chat model is configured), audition voiceover audio in-app, derive or edit narration-timed captions and subtitle style presets alongside imported `.srt`, propose/approve/cancel/recover per-shot paid generation (`Image-01`, `MiniMax`, `Seedance`, and `MiniMax TTS`) under hash-bound confirmation and default `8` calls / `¥40` session budgets, substitute or drag-drop local footage without invalidating unchanged visual asset caches, autosave working drafts separately from immutable formal revisions with conflict recovery, adjust independent 16:9 and 9:16 crop framing per shot, and render cancellable low-resolution draft previews at 30 fps sharing the same cut/audio/subtitle layout as formal MP4 export. Use the **Video Tools** tab to detect an existing Homebrew FFmpeg/ffprobe installation or install a verified signed macOS arm64 LGPL package when configured (`mediaRuntimeManifestPath` / `OCTOPUS_MEDIA_RUNTIME_MANIFEST`); macOS DMG installers still ship without bundled binaries and fall back cleanly to external SRT files when `libass` or a Chinese font is absent. Set `workbenchEnabled: false` in the Host configuration to disable editing, preview rendering, and tool setup while keeping Works playback and history read access intact.

<a id="stage-1-findings"></a>
## Stage 1 findings

- Homebrew FFmpeg 8.1.2 on this machine is `--enable-gpl` and `--enable-libx264`. `inspectFfmpegVersionOutput` marks it not shippable if we were embedding it. V1 uses it as the user-owned runtime after the install script.
- FFmpeg 8 fails closed when concat emits an unused audio pad. Replace-narration uses `concat=…:v=1:a=0` and maps `[narr]`; mix and no-narration keep `a=1`.
- A silent 1 s 640×360 clip plus 0.4 s AAC narration composed to a 1.000 s, 10880-byte H.264/AAC MP4 through `h264_videotoolbox` and native `aac`.
- `openNativePath` has no workspace fence; it can open a file under `$DSH_HOME/media`. `session.openWorkspacePath` must not be reused for media artifacts.
- The live owner for recovery is `SessionController.resolveAgent` after resume. Recovery listens for `agent/created`, then confirms an attached job controller before `ctx.jobs.start`.
- Authorized `provider.e2e.ts` (`retry: 0`) passed against `https://api.minimax.cn`: `speech-2.8-hd` / `male-qn-qingse`, MiniMax-H3-Max 5 s 768P 16:9 text-to-video, and clone-from-synthetic-sample plus first formal TTS.

## Model Experience

Indirectly, through registered media tools and a creation system-prompt section that return request identifiers rather than bytes.

#### KV Cache effect

Tool schemas and the creation-skill section enter the system prompt when the overlay is loaded.

## Known Limitations and Deferred Work

- **No bundled FFmpeg** — use the video-tool setup command in the DMG.
- **No in-app playback** — open/reveal request the system desktop only.
- **Save As** — offered only when a native directory-flow occupant is present; refuses an existing destination; otherwise Copy Path.
- **Paid confirmation** — `userQuestions` is required; absence fails closed.
- **Image-to-video** — imported `png`/`jpg`/`webp` stills go to the selected video provider as `imageIds`; `imageMode: first_last` needs exactly two frames and must not mix with references.
- **Catalogues** — atomic JSON under `$DSH_HOME/media/catalog`, not `ctx.storage.domain`.

### Dev Note

Paid calls fail closed without `userQuestions`, and a missing media runtime must not fail companion boot — only `composeAudiovisual` fails. Catalogues are atomic JSON under `$DSH_HOME/media/catalog` and session events are the owned records, which is why the package publishes no `./invariant` companion; `openNativePath` deliberately has no workspace fence, so do not reroute media artifacts through `session.openWorkspacePath`.
