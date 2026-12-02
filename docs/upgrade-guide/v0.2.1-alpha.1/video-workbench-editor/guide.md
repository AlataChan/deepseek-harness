---
kind: upgrade-guide
description: "Video project editing moved from the Works overlay into a unified main-window Video Workbench with project-owned backing sessions and user-initiated FFmpeg setup."
---

# Unified main-window Video Workbench and verified FFmpeg setup

English | [中文](guide.zh.md)

## Change

1. **Main-window workbench (`main` slot `video-workbench`).** Project creation and editing moved out of the **Works** overlay (`WorksPanel`) into the unified main-window Video Workbench opened from **Home**, **Works**, and `media_save_video_project` cards by `projectId`. **Works** now provides project discovery, job and approval status, and quick playback.
2. **Project-owned backing sessions and default workspace.** `SessionVideoProjectRequest` accepts omitted `workspaceId` and `sessionId` for Home creation and workspace-scoped project operations. Newly created projects allocate a dedicated, hidden (`hidden: true`) backing session protected from direct archival via `workspace/session-archive-guard` (`workspace/session-protected`). Legacy projects keep history and export access and offer explicit **Save a copy as a new project** (`duplicate`).
3. **`media_save_video_project` output and metadata.** `media_save_video_project` adds optional `sourceCopy` and `sourceShots` parameters, includes `title` alongside `projectId` and `revision` in tool output, and emits `presentationMeta` (`kind: 'project'`) for conversation project cards.
4. **User-initiated runtime detection and verification.** `SessionMediaRuntimeStatus` reports capability and install state (`source`, `subtitleMode`, `libassAvailable`, `chineseFontAvailable`, `distributionConfigured`, `installState`) and adds `runtimeInstall`, `runtimeDetect`, and `runtimeCancel` operations; macOS DMG payloads exclude FFmpeg and ffprobe executables, and hosted production download URLs remain unset until signed release approval.

## Migration

1. Update custom `videoProject` callers that previously opened project editing inside **Works** to route to the `video-workbench` `main` slot panel by `projectId`.
2. Update any consumer parsing `media_save_video_project` tool results to expect `{ projectId, revision, title }`.
3. For local release-candidate testing of managed FFmpeg installation, set `mediaRuntimeManifestPath` (or `OCTOPUS_MEDIA_RUNTIME_MANIFEST`) to a signed manifest JSON path, or click **Detect Homebrew** in the Video Tools tab.
