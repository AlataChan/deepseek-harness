# Octopus voice and interactive desktop assistance design plan

English | [中文](2026-12-23-octopus-desktop-assistance-voice-p2.zh.md)

## Summary

**Design proposal.** Extend [Octopus desktop assistance](2026-12-19-octopus-desktop-assistance.md) from single-turn text-field filling to a hands-free, multi-turn voice and interactive desktop assistance workflow on Apple Silicon Macs. Users speak tasks directly in the setup panel or hold a push-to-talk control on the floating bar while staying inside the target app, hear concise spoken guidance or completion feedback offline, and complete multi-step routine UI workflows without clicking through a new confirmation dialog for every sentence.

The design composes four capabilities on top of the existing signed helper and sealed worker architecture. Local push-to-talk speech recognition uses on-demand [SenseVoice](../../packages/experimental/speech-to-text-sensevoice/README.md) so zero raw audio leaves the Mac and zero model weights enter the installer. Persistent paired-app sessions authorize one selected application instance at native Start and remain open across voice or text follow-up turns until the user stops the task, closes the bar, or lets the idle lease expire. Offline spoken replies run through macOS `AVSpeechSynthesizer` with a floating-bar mute toggle and immediate barge-in cutoff within 20 ms. Guarded UI navigation adds non-coordinate Accessibility actions (`perform_ui_action`) behind a deterministic high-impact firewall that never auto-clicks irreversible controls.

This upgrade keeps `deepseek-official` with `deepseek-flash` over HTTPS (`llm-deepseek` and `llm-deepseek-api-key`), leaves official `apps/desktop`, `packages/bundle/desktop-app`, and `desktop-companion` product logic unchanged, keeps every new capability default-off in public builds until Stage P2 qualification passes, and preserves the 15,000,000-byte compressed installer delta limit.

## End-to-end voice workflow in two modes

Both modes start from one explicit native confirmation bound to the chosen running application instance and reuse the same local speech pipeline, floating control bar, and read-only session transcript history.

| Moment | Guide me · 教我做 | Do it for me · 帮我做 |
| --- | --- | --- |
| Setup and voice readiness | Open Desktop assistance, carry over any unsent main-composer draft, and click the inline microphone button. If local SenseVoice is unprepared, show inline one-click model preparation (`HF-Mirror` or `Hugging Face`) inside the modal. | Speak a task such as “Open Notes and draft today’s meeting checklist.” Push-to-talk fills the editable task box, auto-prepares supported quick apps (`TextEdit` or `Notes`) when requested, and hands off to one native Start confirmation. |
| Initial turn and spoken feedback | Draw the click-through highlight on the target control and speak the short guidance step aloud through `AVSpeechSynthesizer` unless muted. | Execute routine UI navigation and verified background text edits across the app’s in-scope windows, then speak a concise completion summary without stealing foreground focus. |
| Hands-free follow-up on the floating bar | Hold the bar’s Push-to-Talk button (`按住说话`) or conflict-checked `⌥Space` shortcut to ask a follow-up question while keeping focus in the target app. A 1,200 ms preview pill shows the transcript with Cancel (`Escape`) and discards provisional text if speech resumes before dispatching `submit_followup_turn`. | Hold Push-to-Talk to issue the next instruction (for example, “Add an item for budget review” or “Switch to the second tab”). The paired worker runs the follow-up turn under the existing app grant without showing a second Start dialog. |
| Barge-in and user takeover | Pressing Push-to-Talk, clicking Next, or pressing Stop stops speech output within 20 ms. Manual typing proceeds normally and hides displaced arrows until re-observed. | Pressing Push-to-Talk or Stop silences speech output within 20 ms. Typing in the target app pauses active mutations immediately, preserves manual edits, and displays “You’re in control.” |
| High-impact boundary | Point to high-impact controls such as Send, Submit, or Delete and speak a clear warning that the user must click them manually. | Refuse auto-execution on any high-impact control, highlight the button through `point_to_control`, speak the confirmation prompt, and wait for the user to click it directly. |

## Architecture and capability ownership

Because `deepseek-flash` accepts text and images rather than native duplex audio streams, Octopus implements voice control as a deterministic local-speech loop around the existing sealed text-and-vision worker rather than adding a cloud audio channel or a bundled media runtime.

```text
[Setup Modal Mic / Floating Bar PTT (⌥Space)]
        |  16 kHz mono PCM16 WAV (volatile RAM only, <= 60 s, 0 disk writes)
        v
[Companion Host ctx.speechToText -> sensevoice-local (~/.dsh/speech-to-text/sensevoice)]
        |  plain-text transcript -> 1200 ms cancelable bar preview -> SessionEvent (JSONL)
        v
[Sealed Multi-Turn Worker (assist-worker.js -> deepseek-flash HTTPS)]
        |---> observe_app / point_to_control
        |---> propose_edit (AXTextArea / AXTextField verified write + readback)
        |---> perform_ui_action (press / toggle / select + high-impact firewall)
        v
[Signed Native Helper Floating Bar + macOS AVSpeechSynthesizer (< 20 ms barge-in)]
```

Each layer preserves strict separation between untrusted UI, local speech recognition, native macOS enforcement, and sealed model execution.

| Layer | Owning files | Responsibilities |
| --- | --- | --- |
| Fork desktop profile seed | [desktop-profile-plugins.json](../../scripts/desktop-profile-plugins.json), [voice-input-bundle](../../packages/experimental/voice-input-bundle/README.md), [desktop-speech-transcribe](../../packages/experimental/desktop-speech-transcribe/README.md) | Seed `@deepseek-ai/dsh-experimental-speech-to-text`, `@deepseek-ai/dsh-experimental-speech-to-text-sensevoice`, and `@deepseek-ai/dsh-experimental-api-speech-to-text` into the fork desktop profile so `ctx.speechToText` and `speechController` on the [voice input subsystem](../subsystems/voice-input.md) are available without modifying official `packages/bundle/desktop-app` or bundling model weights. |
| Client setup panel and composer bridge | [DesktopAssistModal.tsx](../../packages/experimental/desktop-operation/src/client/DesktopAssistModal.tsx), [mount.ts](../../packages/experimental/desktop-operation/src/client/mount.ts) | Carry over unsent main-composer drafts on open, display inline SenseVoice readiness and download progress through `speechController.follow` and `speechController.prepare`, record modal push-to-talk audio via Web Audio into 16 kHz mono PCM16 WAV, and populate the editable task draft via `speechController.transcribe`. |
| Companion Host speech relay and supervisor pipe | [assist-host.ts](../../packages/experimental/desktop-operation/src/assist-host.ts), [assist-supervisor.ts](../../packages/experimental/desktop-operation/src/assist-supervisor.ts) | Relay bounded `transcribe_bar_audio` requests from the helper over the authenticated supervisor pipe to local `ctx.speechToText.transcribe` with `AbortSignal` cancellation on Escape or Stop, returning plain text and latency metrics while never persisting audio or forwarding raw audio to any remote model endpoint. |
| Signed native helper | [AssistUI.swift](../../packages/experimental/desktop-operation/native-assist/swift/AssistUI.swift), [main.swift](../../packages/experimental/desktop-operation/native-assist/swift/main.swift), [assist_ax.m](../../packages/experimental/desktop-operation/native-assist/core/assist_ax.m) | Embed `NSMicrophoneUsageDescription` in `__TEXT,__info_plist`, report non-prompting Microphone authorization status in `--probe`, capture volatile in-memory PCM16 audio via `AVAudioEngine` strictly while Push-to-Talk is held, render the 1,200 ms cancelable preview pill, speak concise feedback through `AVSpeechSynthesizer`, and enforce native Accessibility checks plus the high-impact firewall on `perform_ui_action`. |
| Sealed multi-turn worker | [assist-worker.ts](../../packages/experimental/desktop-operation/src/assist-worker.ts), [assist-service.ts](../../packages/experimental/desktop-operation/src/assist-service.ts), [desktop-operation README](../../packages/experimental/desktop-operation/README.md) | Keep the closed Cordis `AgentLoop` alive in `awaiting_followup` across verified follow-up turns under the immutable initial launch grant (`targetPid`, process start time, bundle identity, `allowedDocuments`, mode, image policy, and route digest), flush every accepted turn transcript to `_no-cwd` session JSONL before dispatch, and tear down deterministically on Stop or idle lease expiration. |

## Multi-turn protocol, voice pipeline, and session states

### Bounded local audio capture and transcription

1. Push-to-talk capture runs only while the user physically holds the floating bar microphone button or the conflict-checked `⌥Space` shortcut (verified by hardware input attribution in the helper). Background listening, wake words, and continuous microphone streams remain forbidden.
2. Audio capture uses 16 kHz, 1-channel, signed 16-bit little-endian PCM wrapped in a canonical WAV header with a hard ceiling of `maxPttDurationMs` (`60000` ms, or `1,920,000` PCM payload bytes). Reaching the ceiling stops capture cleanly and submits the captured buffer for transcription.
3. All audio buffers live solely in volatile memory. The helper zeroes and releases PCM buffers immediately after transmitting a `transcribe_bar_audio` frame or upon `Escape`, Stop, or takeover cancellation; Companion Host never writes audio to disk, SQLite, or the attachment store.
4. When SenseVoice returns a non-empty transcript, `AssistBarView` displays a cancelable preview pill for `transcriptPreviewMs` (`1200` ms). Pressing `Escape`, clicking Cancel, or starting a new Push-to-Talk utterance before the preview timer fires discards the provisional transcript immediately so superseded speech never dispatches.

### Helper-to-worker multi-turn framing

The authenticated Unix socketpair extends its monotonic-sequence framing with two turn-level messages while preserving all existing handshake, heartbeat, and revocation guarantees:

- `submit_followup_turn`: `{ op: 'submit_followup_turn', turnSeq, text, inputModality: 'voice' | 'bar-text', expectedRevocationSeq }`. The helper emits this frame only after hardware-attributed confirmation (bar-text Enter or completed non-cancelled Push-to-Talk preview) while the worker is in `awaiting_followup`. The worker rejects the frame if `expectedRevocationSeq` is stale, another turn is in flight, or `multiTurnEnabled` is `false`. Before invoking the model, the worker appends the accepted text as a standard user message `SessionEvent`, flushes the `_no-cwd` JSONL log to disk (`Model-visible ⟺ logged`), and grants one fresh initial `observe_app` permit for the new turn.
- `turn_completed`: `{ op: 'turn_completed', sessionId, turnSeq, outcome, verifiedEdits, verifiedActions, summary, speakText }`. Sent by the worker when a turn settles in multi-turn mode. The worker transitions to `awaiting_followup` and arms `idleFollowupTimeoutMs` (`300000` ms, renewed on each verified follow-up or Resume). Only explicit Stop, bar closure, ownership loss, fatal error, or `idleFollowupTimeoutMs` expiration emits terminal `worker_result` and tears down the process group.

### Immutable paired-session scope across follow-up turns

Follow-up turns never widen the authority granted at native Start. The target application PID and kernel start time, bundle identity, canonical document scope ceiling, mode (`guide` cannot upgrade to `edit`), image sharing policy (`text-only` cannot upgrade to `masked`), model route digest, and allowlists remain immutable for the lifetime of the paired session. If a spoken follow-up asks to control a different application (for example, “Now open Safari and search…”), the worker executes zero actions outside the paired app and replies with a concise bar notice and spoken prompt instructing the user to start a new paired session for that app.

### Spoken feedback and barge-in rules

When `spokenFeedbackEnabled` is `true` and the floating bar is unmuted, `AssistUI.swift` reads the bounded `speakText` string (`<= 160` characters) from `point_to_control` guidance steps, `turn_completed` summaries, and high-impact refusal notices using macOS `AVSpeechSynthesizer` in the active session locale (`zh-CN` or `en-US`). Pressing Push-to-Talk, clicking **Take over**, typing in the target app, toggling Mute, or triggering Stop invokes `stopSpeaking(at: .immediate)` within 20 ms so system speech never talks over the user or feeds back into the microphone.

### Paired-session state machine

| State | Entry trigger | Allowed transitions |
| --- | --- | --- |
| `awaiting_confirm` | Helper displays `NativeConfirmView` | Verified Start → `active_turn`; Cancel / timeout → `terminated` |
| `active_turn` | Initial Start or accepted `submit_followup_turn` | Turn finishes (`multiTurnEnabled: true`) → `awaiting_followup`; Turn finishes (`multiTurnEnabled: false`) → `terminated`; User input / Take over → `paused`; Unsettled mutation failure → `unresolved`; Stop / ownership loss → `terminated` |
| `awaiting_followup` | Worker emits `turn_completed` | Hold PTT → `capturing_ptt`; Submit bar text → `active_turn`; Idle timeout / Stop / bar close → `terminated` |
| `capturing_ptt` | Verified PTT button press or `⌥Space` hold | Release PTT → `transcribing_ptt`; `Escape` / Stop / bar close → `awaiting_followup` or `terminated` |
| `transcribing_ptt` | Bounded WAV sent to Host SenseVoice | Transcript ready → `previewing_transcript`; Empty / error / cancelled → `awaiting_followup`; Stop → `terminated` |
| `previewing_transcript` | Non-empty transcript displayed for `transcriptPreviewMs` | Timer elapses → `active_turn` (`submit_followup_turn`); New PTT press → discard & `capturing_ptt`; Cancel / `Escape` → `awaiting_followup`; Stop → `terminated` |
| `paused` | Target-app input, Take over, or focus refusal | Verified Resume → `active_turn`; Pause lease expiry / Stop → `terminated` |
| `unresolved` | Post-submission crash or write failure before verification | Local recovery check only (no further mutations) → `terminated` |
| `terminated` | Stop, bar close, fatal error, or lease expiry | Terminal; release `lease.fd`, zero buffers, close session, confirm teardown |

## Guarded UI actions and high-impact firewall

### `perform_ui_action` tool specification

To support multi-step voice workflows beyond text fields without reintroducing brittle coordinate clicking or synthetic HID injection, `edit` mode registers a fourth model tool, `perform_ui_action`, strictly when `uiActionsEnabled` is `true` in sealed policy.

- **Parameters**: `{ controlRef: string, action: 'press' | 'toggle' | 'select', expectedChecked?: boolean }`. The model references only opaque `controlRef` identifiers returned by the latest `observe_app` call in the current turn; raw coordinates and `CGEventPost` synthetic mouse or keyboard events remain forbidden.
- **Supported Accessibility roles**: `press` invokes `kAXPressAction` on `AXButton`, `AXRadioButton`, `AXPopUpButton`, `AXMenuButton`, `AXDisclosureTriangle`, and `AXTabGroup` tab buttons; `toggle` invokes `kAXPressAction` on `AXCheckBox` and verifies the boolean `kAXValueAttribute` flip against `expectedChecked`; `select` sets `kAXSelectedAttribute = true` (or invokes `kAXPressAction` when selection is action-driven) on `AXRow`, `AXOutlineRow`, and `AXMenuItem`.
- **Pre-execution verification and durability**: Before executing `AXUIElementPerformAction`, `assist_ax.m` revalidates live `targetPid` and kernel start time, exact `CFEqual` window and element identity from the latest observation, `document_matches_scope`, non-secure classification, allowlist rule match, and frontmost `inputQuietMs` quiet period. Inside `assist-service.ts`, a durable `prepared` row is committed to `desktop-assist-actions.sqlite` (advancing SQLite `SCHEMA_VERSION` monotonically to add `action_kind: 'edit' | 'ui_action'`) before authorizing the helper, and a verified completion automatically grants one fresh `observe_app` permit so the next step can inspect updated UI state.

### Deterministic high-impact action firewall

Both `assist-service.ts` (before persistence) and `assist_ax.m` (before `AXUIElementPerformAction`) independently evaluate a deterministic high-impact classifier so neither prompt injection nor a mislabeled model call can auto-click an irreversible control.

| Category | Deterministic match criteria (role, subrole, identifier, or localized title/label) | Enforced behavior |
| --- | --- | --- |
| Outbound send and publish | Controls matching `Send`, `Submit`, `Post`, `Publish`, `Share`, `Reply All`, `发送`, `提交`, `发布`, `分享`, `全部回复` | Refuse auto-execution; return `requires-user-click` |
| Destructive mutation | Controls matching `Delete`, `Remove`, `Trash`, `Erase`, `Format`, `Empty`, `Clear All`, `Overwrite`, `删除`, `移除`, `移到废纸篓`, `抹掉`, `清空`, `覆盖` | Refuse auto-execution; return `requires-user-click` |
| Financial, auth, and app lifecycle | Controls matching `Pay`, `Buy`, `Purchase`, `Checkout`, `Confirm Order`, `Authorize`, `Grant`, `Install`, `Uninstall`, `Quit`, `支付`, `购买`, `结账`, `授权`, `安装`, `退出` | Refuse auto-execution; return `requires-user-click` |
| System modal sheets and cross-app targets | Any control inside an `AXSheet`, `AXSystemDialog`, save/overwrite alert, permission prompt, or outside the paired `targetPid` | Refuse auto-execution; return `requires-user-click` |

Whenever the firewall triggers, the helper performs zero clicks, calls `point_to_control` to highlight the target button on screen, displays and speaks a concise user-action prompt (“This action requires your click — highlighted for you”), and waits for the user to click it manually or continue with another instruction.

## Privacy, permissions, and configuration

### Four-permission degradation matrix

| macOS permission | Requirement | Behavior when missing or revoked |
| --- | --- | --- |
| Accessibility | Required for all real-app modes | Setup panel blocks Start and guides drag-to-grant (`Privacy_Accessibility`). |
| Input Monitoring | Required for `Do it for me`, global emergency Stop, and global `⌥Space` Push-to-Talk | `Guide me` stays usable via bar buttons; `Do it for me` and global shortcuts stay disabled (`Privacy_ListenEvent`). |
| Microphone | Optional; required only for voice input | Setup modal and floating bar remain fully usable by text; voice buttons show a clear inline link to `x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone` without blocking tasks. |
| Screen Recording | Optional; window titles and authorized masked crops | Titles degrade to window order/bounds with zero-pixel outline preview; tasks run in `text-only` mode (`Privacy_ScreenCapture`). |

### Sealed policy configuration additions

Every new Stage P2 setting defaults to off in `DEFAULT_ASSIST_POLICY_CONFIG`, lives in the immutable sealed policy ceiling (intersected against writable preferences so profile patches can only disable or tighten limits), and is enabled selectively in internal pilot manifests (`p2-internal-pilot-v1`).

| Field | Public default | Purpose |
| --- | --- | --- |
| `voiceInputEnabled` | `false` | Enables modal and floating-bar Push-to-Talk transcription via local SenseVoice. |
| `spokenFeedbackEnabled` | `false` | Enables offline `AVSpeechSynthesizer` spoken guidance and summaries on the floating bar. |
| `multiTurnEnabled` | `false` | Keeps the paired worker alive in `awaiting_followup` across follow-up turns under one native Start. |
| `uiActionsEnabled` | `false` | Registers `perform_ui_action` in `edit` mode behind the deterministic high-impact firewall. |
| `uiActionAllowlist` | `[]` | Lists permitted app bundle IDs, signing teams, version ranges, and eligible AX action roles (`press`, `toggle`, `select`). |
| `maxPttDurationMs` | `60000` | Maximum length of one Push-to-Talk capture buffer (`1,920,000` PCM bytes at 16 kHz mono PCM16). |
| `transcriptPreviewMs` | `1200` | Cancelable preview window on the floating bar before dispatching a voice follow-up turn. |
| `idleFollowupTimeoutMs` | `300000` | Maximum idle duration in `awaiting_followup` before closing the paired session and releasing the lease. |

## Staged delivery and acceptance

Each sub-stage ships behind its own sealed policy flag and requires focused automated tests, installer checks, and real-app verification before advancing.

| Stage | Deliverables | Condition to proceed |
| --- | --- | --- |
| P2a · Modal voice and SenseVoice readiness | Seed speech-to-text plugins in [desktop-profile-plugins.json](../../scripts/desktop-profile-plugins.json), wire `readComposerDraft` in [mount.ts](../../packages/experimental/desktop-operation/src/client/mount.ts), and add inline SenseVoice readiness plus Push-to-Talk microphone input in [DesktopAssistModal.tsx](../../packages/experimental/desktop-operation/src/client/DesktopAssistModal.tsx). | 100% V8 coverage on `src/client/**` and `src/assist-remote*.ts`; verified one-click `HF-Mirror` / `Hugging Face` model prep; spoken task fills draft and triggers quick-app auto-preparation cleanly; `0 MB` added to compressed DMG delta. |
| P2b · Floating-bar voice loop, multi-turn worker, and TTS | Add `NSMicrophoneUsageDescription` to helper Info.plist, `AVAudioEngine` volatile PTT capture (`按住说话` + `⌥Space`), supervisor `transcribe_bar_audio` relay, 1,200 ms cancelable preview pill, `submit_followup_turn` / `turn_completed` multi-turn worker loop, and `AVSpeechSynthesizer` spoken feedback with mute and barge-in. | Zero audio bytes found in SQLite, session JSONL, attachments, or outbound HTTP requests; `< 20 ms` TTS barge-in latency and `< 100 ms` takeover latency; provisional transcript discarded on resumed speech or `Escape`; live 3-turn voice E2E passes on `TextEdit.app` and `Notes.app`. |
| P2c · Guarded UI actions and high-impact firewall | Add `perform_ui_action` across `assist_ax.m`, `main.swift`, `assist-service.ts`, and `assist-worker.ts`, bump SQLite `SCHEMA_VERSION` for `action_kind`, and enforce the dual-layer deterministic high-impact firewall. | 100% refusal on all high-impact test cases (Send, Submit, Delete, Pay, Publish, Quit, OS sheets) with verified `point_to_control` highlight; 29/30 uninterrupted routine action trials succeed with zero wrong-target clicks; [keyless recorded-session snapshots](../testing.md) cover multi-turn voice follow-ups and high-impact refusals. |

### Release verification gates

- **Installer size and bundle hygiene**: Run `verify-desktop-cua-hygiene.mjs` against the excluded baseline and confirm the combined compressed installer delta remains below `15,000,000` bytes with zero bundled speech models and zero bundled FFmpeg/media runtimes.
- **Zero-audio-persistence and privacy audit**: Inspect SQLite rows, `_no-cwd` session JSONL, attachment storage, crash artifacts, and intercepted HTTP requests to `api.deepseek.com` during multi-turn voice runs; require zero raw audio bytes persisted or transmitted and verify only accepted text transcripts appear in the session log.
- **Permissions and dual-DMG verification**: Verify both the standard default-off DMG (`dist/octopus_DSH.dmg`) and internal pilot DMG (`dist/pilot/octopus_DSH.dmg`) pass all readiness and 14+ installed smoke checks, including denied Microphone graceful degradation and helper `NSMicrophoneUsageDescription` seal validation.
- **Live macOS multi-turn E2E**: Execute a real end-to-end voice-WAV → local SenseVoice → `deepseek-flash` multi-turn session on macOS `Notes.app` and `TextEdit.app` verifying creation/navigation, text editing with readback, spoken feedback barge-in, and high-impact button refusal before opening P2 to general pilot testers.
