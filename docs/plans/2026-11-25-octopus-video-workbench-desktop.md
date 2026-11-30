# octopus_DSH desktop video workbench experience plan

English | [中文](2026-11-25-octopus-video-workbench-desktop.zh.md)

**Status**　Phase A will ship a single workbench in the main desktop window with a collapsible source panel. Per-project allowances and project-distributed on-demand FFmpeg are approved. Phase A will verify the specific build and its release requirements. Provider verification and the Pro runtime follow the integration plan. [Integration plan](2026-11-22-octopus-video-workbench.md)

## Interface and entry points

Phase A puts one Video Creation editor in the main content area of the desktop window. Home, Works, and conversation project cards open this editor, addressing existing projects by project ID. The wide layout puts the preview in the center, shots and audio below, and selected-shot settings and the collapsible source panel on the right. The narrow layout prioritizes the preview and shot list and offers expandable settings and sources. Review a separate OS window later.

| Entry point | Behavior |
| --- | --- |
| Home → Professional capabilities → Video Creation | Open the workbench directly. New projects use the active workspace. With no active workspace, the app creates and registers a local video workspace on the first creation request. The new-project view offers topic and import paths, plus recent projects. |
| Works overlay | Browse projects, finished videos, and exports. Remove the editing form from the overlay. Continue editing opens the same project's latest revision. Historical revisions are available in the workbench. |
| Conversation | The Agent saves agreed copy, shots, and asset references as a project draft scoped to the active workspace. The project card opens that project in the same workbench by ID. |
| Overlays inside the workbench | Use overlays for asset selection, voice auditions, cost approval, and export details. Closing an overlay preserves the editing position and entered values. |

Reuse existing Client slots. Mount the Home shortcut in `conversation.hero.capabilities.item`, the editor in `main`, the Works entry in `sidebar.footer.action`, and overlays in `shell.overlay`. While the editor is closed, Works indicates running jobs or pending approval. Its overlay shows projects and their status and links back to the workbench. The wide layout starts at 960 CSS px of available editor width.

The first-release source panel is read-only and shows the copy, shots, and asset references associated with the current project. The Host checks workspace and session access when reading the source or returning to the source conversation. Projects with no source conversation use the full editor. Editing and preview remain available if the source disappears or becomes inaccessible. Opening and closing the source panel preserves the player instance. Returning from the source conversation restores the autosaved draft, selected shot, and preview position by project ID. Show stale or unavailable preview status and offer to render it again.

With `workbenchEnabled: false`, hide the Home entry and project editing actions. An old project link explains that editing is disabled and returns to Works. The Host rejects new project creation and editing. Submitted jobs settle using their saved records, and existing exports remain available to play and save to a local folder.

## Project sessions and job ownership

Each new project has one durable backing session. Browsing the workbench queries projects by authorized workspace. On creation the Host binds the project and session using a stable request ID, and a retry recovers the same records. Home, Works, and conversation links restore the binding by project ID. The Host checks that project, session, and workspace agree. A legacy project reuses its original session when durable evidence identifies it unambiguously. Users can access history and exports for projects without a verified session and explicitly save a copy as a new project in the same workspace. Prior jobs recover through their original sessions. Switching the active workspace preserves existing bindings.

The default `standard` Agent in the project session drafts from a topic using the user's configured text model and the normal session log. If a model is missing, retain the draft and keep the import path available. Conversation-started projects record a source-session reference, and project operations run in the backing session. Budgets, approvals, generation jobs, and restart recovery use that same session. Users can resume pending approvals on return. Reopening or retrying cannot reset the budget or submit the same paid job twice.

Hide new dedicated project sessions from the ordinary conversation sidebar and search. Users access those records through the project. The Host denies direct session archive or deletion while a project references the session. A legacy project that references an ordinary conversation keeps its usual visibility and receives the same deletion protection. Archiving a project preserves its session, budget, and recovery records.

The cost approval overlay presents the backing session's own pending `userQuestions` prompts. It uses the existing answer API with the original session and call IDs. If a question is canceled, expires, or its approval parameters change, the page refreshes its original state and the media service decides whether to ask again. The Host admits paid calls based on the original answer it received and verified.

For the first release, each new project has its own session allowance, with defaults of 8 paid calls and ¥40 of estimated spend. Creating a project increases the total available allowance. Workspace and daily aggregate caps are deferred. Show used and remaining allowance in the project. Legacy projects sharing a session share its allowance. Preview renders locally and consumes zero paid calls and zero budget.

## Creation and editing

The topic flow asks for a topic, target duration, and aspect ratio. The Agent drafts editable copy and a shot list with an estimated duration and visual source for each shot. After importing photos, videos, screenshots, audio, or SRT, users can drop or add assets to the selected shot. Missing assets appear on their shots with actions to import or request generation. The import flow opens the editor directly.

Phase A migrates asset import, shot ordering and trimming, timed narration placement, music selection, SRT import and export, revision history, and local export. The first release uses a shot list and the existing narration start-time controls. Each shot stores a crop focal point and zoom for 16:9 and 9:16 independently. Switching aspect ratios preserves the other framing. Legacy revisions without framing settings keep their original composition. Open shot recipes from shot settings after meeting the integration plan's Pro runtime and asset licensing requirements.

Phase B adds in-project narration auditions and editable captions timed from shot copy and narration segment durations. Initial caption options cover size, position, and background presets. Word-level timing, automatic transcription, and a fully draggable multitrack timeline remain topics for later review.

After a short pause in editing, atomically save the working draft with its base revision and show the save status. Reopening recovers the last draft written to disk. On exit, offer to save a revision, discard the draft, or stay. Both the Agent and the page submit with an expected revision. On `project-conflict`, retain the draft alongside the latest revision so the user can inspect differences and reapply edits or save a copy. Exports use an explicit saved revision, and background jobs continue outside the page. Failure preserves the draft, generated assets, and last successful export.

## Preview and base runtime

Render a temporary low-resolution, low-bitrate MP4 from the current draft with FFmpeg. Support both single-shot and full-video previews. The Host checks project and workspace access and plays the result through the existing authenticated desktop transport. Preview and export share aspect ratio, per-shot crops, cut points, audio mix, and subtitle filter settings. Lay out captions at the target resolution before downscaling preview frames. For the same input, framing, audio start, and caption placement must match. Cut points and caption timing may differ by at most one frame. Preview resolution and bitrate may be lower. Label draft previews and prompt for a refresh after edits.

Keep the export frame rate in previews. An edit cancels the obsolete render and marks the last playable preview as stale. A late completion cannot replace the current preview. Cache within the workspace and project by draft content, shot range, aspect ratio, asset digests, and runtime version. Clean temporary files after cancellation and evict expired or excess cache entries by last use. Keep files in use until playback closes. Proposed Phase A targets on an M1 Mac with 8 GB RAM and an SSD, using local assets, an installed runtime, and a cold cache, are ≤ 3 seconds for one 5-second shot and ≤ 15 seconds for a 45-second video. Include both aspect ratios and Chinese captions. Measure from click to first playable frame and record the slowest of three runs.

In Phase A, the project distributes FFmpeg and ffprobe for macOS arm64. If the runtime is missing at the first preview or export, the user clicks Install Video Tools in the app. The app downloads it, verifies it, and installs it in application data. The DMG ships without these tools. Pin the candidate LGPL build's source and SHA-256, and check libass, Chinese fonts, H.264, and AAC. Existing Homebrew runtimes may be used if they pass the same checks. After cancellation or failure, import, editing, and draft save remain available, with retryable setup for preview and export. Verify on a clean machine without Homebrew before full release. [Stage 0 results](2026-11-23-octopus-video-workbench-stage-0.md) · [Current setup script](../../scripts/install-media-runtime.sh)

Before release, review the licenses for FFmpeg and each dependency, and prepare applicable license notices, source availability, a reproducible build recipe, signatures, and a checksum manifest. Pin the release and mirror URLs and verify downloading and signature validation from mainland China. If the build, licensing, or hosting is pending, the existing Homebrew route and external SRT remain a separately approved preview release option with clear prerequisite and subtitle labels. Full release requires verified Chinese subtitle burn-in.

Burn-in mode uses verified libass and readable Chinese fonts. If capability is missing, show External subtitles and export a plain MP4 with a matching SRT. The preview names the selected subtitle mode. First-release acceptance requires playback of MP4s with burned-in subtitles. Test external subtitles as a separate fallback.

## Implementation order

| Phase | Delivery scope | Review and acceptance |
| --- | --- | --- |
| A · Navigation and local editing | One main-window editor, read-only sources and return-state recovery, project sessions, editor migration, draft recovery, per-aspect framing, FFmpeg setup, quick preview, and export. | On a clean Apple Silicon Mac, preview and export both aspect ratios from Home with local assets. Check Chinese burn-in, external SRT, project identity across all three entry points, and return-state recovery. Cover setup cancellation and recovery, legacy projects, crash recovery, and concurrent edits. |
| B · Topic, draft, and generation | Topic drafting, in-project voice auditions, basic captions, generation by shot, costs, and progress. | Complete the first-release topic flow. Cover approval, cancellation, budget enforcement, job recovery after reopening, and visual reuse after changing narration. |
| C · Pro editing | Extend shot recipes, previews, and caption styling. Review pop-out windows, asset libraries, and batch exports based on usage. | Produce a demo using real product screenshots. Meet the integration plan's Pro rendering and asset licensing requirements. |

Review the project-session link, autosaved draft, and per-aspect framing under the persistence process before implementation. Phase A delivers the corresponding compatibility or migration record and a bilingual upgrade guide for the move from Works to the editor. Cover Host persistence, authorization, and archive protection, plus Client entry points, feature flag, conflict feedback, and layout at 959 and 960 CSS px. Use a keyless session replay for approvals and restart recovery, and an installed macOS build for normal entry-point acceptance. [Persistence review](../cookbook/reviewing-persistence-type-changes.md)

In the prototype, ask participants to use the source copy to make three shot or narration edits and preview the video. Record returns to the conversation, time, and missed edits. Check playback continuity when toggling the source panel, state recovery after a conversation round trip, and editing a source-free project opened from Home. Reconsider an interactive conversation panel if users frequently need to follow up with the Agent and side-by-side interaction reduces trips and time without increasing missed edits.

## First-release acceptance scenario

A new user on an Apple Silicon Mac without Homebrew starts from a nonprofit event topic in Home, imports three photos, edits the copy, and auditions and approves narration. Before the first preview, they initiate video tools setup from the workbench and pass the capability check. They preview captioned landscape and portrait cuts and export both as 30–45 second MP4s with burned-in captions. After reopening, they replace one narration segment and export again. Verify visual reuse and playback of the previous export. Also verify canceled paid approval, missing assets, retry after export failure, and cross-workspace rejection.
