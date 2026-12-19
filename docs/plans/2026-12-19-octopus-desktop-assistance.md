# Octopus desktop assistance design plan

English | [中文](2026-12-19-octopus-desktop-assistance.zh.md)

## Summary

**Proposal for review.** A user picks one window and chooses who operates it. **Guide me** points out the next control while the user works. **Do it for me** previews one edit, waits for approval and checks the result. The user can take over at any point.

Start on Apple Silicon Macs with text input. Pilot guidance first. Enable editing separately for tested applications and controls. Live voice and video remain optional research. The [Skydive analysis](https://gaocegege.com/Blog/genai/codex-skydive) and [user guide](https://help.openai.com/en/articles/20001745-using-skydive-on-your-mac) inform the interaction design. Octopus requires an explicit resume after takeover.

## One task in two modes

A user opens a training registration form and asks “Where do I enter my department?” The following examples use a sample form with no external submission. The pilot must also work in a real application before release.

| Moment | Guide me · 教我做 | Do it for me · 帮我做 |
| --- | --- | --- |
| Find the field | Outline “Department” and say “Enter your department here”. The user types. | For “Enter Community Services as my department”, show the application, form and proposed change from blank to “Community Services”. |
| Continue | The user selects “Next”. Read the window again and move the highlight only if the step is complete. | “Confirm this edit” authorizes one change. Read the field back. Show “Department filled in. Form not submitted” only after a match. |
| User intervenes | Typing is expected. Remove a displaced highlight until its target is located again. | If the user types first, withdraw the preview. Show “You’re in control. Check the form before continuing”. Preserve the user’s edit. |
| Finish | Show where the user can review the form. | Leave submission to the user. Record verified edits and any unresolved result separately. |

For “Show me how to create an Excel pivot table”, highlight **Insert** only when the control is identifiable in the selected window. If the ribbon or canvas cannot be located reliably, give text instructions and let the user proceed. Qualify Excel separately before promising automated edits.

## Entry and controls

1. Open **Desktop assistance** from Home’s existing capabilities menu or the conversation composer. Both open the same setup panel. Keep the current conversation, draft and model choice intact. No first-launch prompt, persistent listener or automatic capture.
2. Pick a visible window locally. Default to **Guide me**. Show the app, mode, model provider and data to be shared. Use one native Start button. Read no window contents until the user starts. Explain each missing permission where needed, with a link to system settings and “Check again”. If the desktop is busy, offer to return to the owning task when authorized.
3. Show a compact control bar beside the target with the mode, target, current step, **Take over** and **Stop**. Guidance substitutes **Next** for Take over. Clicking Stop or pressing the task’s conflict-checked emergency shortcut ends the task. Closing the bar stops it. Closing a menu only dismisses the menu.
4. Changing mode, window or model ends the old authorization. After local confirmation, open a fresh restricted session with just the reviewed task text and chosen model. A chat request, a page instruction or elapsed time cannot grant control.

Use the [existing entry slots](../../packages/experimental/desktop-browser/src/client/mount.ts) and [shared UI primitives](../../packages/client/ui-primitives/README.md) for setup and results. Use typed translations. Keep the native bar keyboard accessible and visible at screen edges, with readable light and dark themes. Highlights ignore clicks, avoid the control they describe and disappear on occlusion, display change or loss of the target.

## How Octopus enforces each choice

Build inside the seeded [desktop-operation plugin](../../packages/experimental/desktop-operation/README.md). Its [current registration](../../packages/experimental/desktop-operation/src/index.ts) starts a driver client per matching agent. The [preset](../../packages/experimental/desktop-operation/preset/desktop-operation/agent.cordis.yml) also includes shell and file tools. Keep that advanced preset, the `agent-desktop` default, `standard`, the agent loop and official desktop shell unchanged.

| Owner | Proposed responsibilities |
| --- | --- |
| Desktop plugin | Use the existing `conversation.hero.capabilities.item` and `conversation.input.left` slots. A typed Typert Remote requests setup and reports state. Native Start issues a one-use launch ticket. Consume it when binding the desktop connection, session, agent, mode, window and model route. Keep authorization in memory only. |
| Restricted session | Propose an unlisted `desktop-assist` preset with a fixed composition. Require a live local grant at creation and dispatch. Reject direct selection, inherited access, restored execution, schedules, [IM entry](../../packages/experimental/im-feishu/src/session-provider.ts) and [cloud publication](../../packages/experimental/im-feishu/src/cloud-release.ts). Extend both local-only checks to the new preset and its tools. |
| Model tools | Both modes expose `observe_window` and `point_to_control`. Only assisted editing adds `propose_edit`. The Host validates the proposal and waits for a one-use decision from the native bar. The model has no approval, resume or raw input tool. |
| Local controller | Reuse the [supervisor](../../packages/experimental/desktop-operation/src/supervisor.ts) and [exclusive lease](../../packages/experimental/desktop-operation/src/lease.ts). One signed helper owns the bar, annotations, interruption and a private channel to pinned `cua-driver` in direct mode. Keep both processes under supervision for the lifetime of the lease. No new background service. |

The [MCP bridge](../../packages/mcp/mcp-client/src/tools.ts) registers the server’s tool list. Keep that list private in the new session. Mount only the named tools, restrict inherited tools and apply a per-agent [execution guard](../../packages/core/tools/README.md) to every dispatch. Abort startup on unexpected registrations. Exercise direct calls and subcalls as well as the model’s tool list. No shell, files, browser, clipboard, delegation, arbitrary coordinates or foreground fallback.

### When an edit may proceed

1. Assign each observed control an opaque reference. Keep the app process instance, window and document identity, display layout, control state and an increasing revision locally. Treat screen text as untrusted. The pilot permits only `set_value` on tested, reversible plain-text draft fields without external effects. Leave credentials, permission dialogs, sending, submitting, publishing, deletion, payments and unknown actions to the user.
2. Bind approval to the task, revision, exact field, previous value, proposed value and a single action ID. Denial or expiry discards it. Resolve the control again just before dispatch. A new [Cua observation](../../packages/experimental/desktop-operation/native/skills/cua-driver/SKILL.md) invalidates old element tokens. Match the intended control uniquely and use its fresh token. Any mismatch voids approval.
3. Serialize the final revision check, approval consumption and submission of one native action with local revocation. Allow one action in flight and no pending batch. The current supervisor passes through standard I/O. A Host check alone leaves a gap before input. Require a check inside the executor at the point of delivery. If the pinned driver cannot provide it, keep editing off until a verified driver revision can.
4. Report success only after a matching readback. If delivery was possible and the result is unverified, show “Result unknown. Check the field”. Never replay the write automatically. A fresh authorized read can resolve the outcome. A second edit always needs a new preview.

## Takeover, stopping and recovery

Stop runs locally even if the model, network or WebView stalls. The native executor owns the task revision. The helper reports input activity without recording keystrokes. Only trusted local gestures can approve or resume. Suspend editing if input attribution fails. In guidance, users can type and scroll freely. Hide stale highlights and wait for Next before reading again.

| Trigger | Local response | Next user action |
| --- | --- | --- |
| Waiting for confirmation | No writes. Moving to the bar, dragging it or using its keyboard controls keeps the preview open. Clicking, scrolling or typing in the app cancels the preview and pauses the task. | Confirm one edit, decline it or take over. |
| Take over at any time, or physical input outside the bar after approval | Revoke first, advance the revision, stop new reads and writes, discard proposals and cancel outstanding work. Discard late results. | “Resume” rechecks access, issues a fresh grant and reads the target again. Old requests stay invalid. Never resume on idle. |
| Focus leaves both target and bar, a dialog opens, or the layout or field changes under a pending edit | Hide stale marks, invalidate the revision and pause. Never follow focus into another window. | Recheck the original target or pick a new one. Each edit needs fresh approval. |
| Task ends, user stops, target closes, device locks, permission is revoked, owner disconnects or a process fails | Revoke, cancel pending work, remove the bar and marks, shut down both children and wait for exit. Keep exclusive ownership until exit is confirmed. | Review the outcome. Start another task only after cleanup. Reopening history never resumes control. |

An action submitted before revocation can still take effect. Keep it unresolved until independently verified. A paused task holds the lease for a proposed two minutes, then ends. The proposed confirmation window is 30 seconds from preview. Validate both limits in plugin configuration. The bar shows the remaining time. Expiry discards the proposal.

## What the model can see

Local desktop control can still send data to a remote model. Before Start, identify the provider and explain that task text, selected control labels, allowed values and approved images can enter session history. Keep the window list, unrelated windows, raw accessibility trees and device input on the Mac. Never capture a password field. Block the observation if sensitive content cannot be excluded.

1. Read only the selected window on a user step or verification. Send a compact accessibility summary and then changes against a known base. If the base is missing after context compaction or the target changes, discard the difference and obtain a fresh approved summary. Compare controls locally before reusing a highlight.
2. If text is insufficient, offer an image-capable model a single cropped view only after the user reviews the exact redacted crop and accepts storage. Exclude other windows and overlays before capture. Declining, an unsupported route or an unsafe crop leaves text guidance available. No full desktop stream, continuous microphone or background recording.
3. Record model-visible observations through existing tool results and approved [attachment references](../../packages/attachment/attachment/README.md). Use a base identifier for differences and persist enough sanitized content to replay them. Store action status separately from live authorization. Never replay desktop input. Keep diagnostic metrics free of images, window titles, field values and keystrokes.

## Delivery and acceptance

Keep both modes off by default during the pilot. The [Cua integration plan](2026-12-01-octopus-desktop-operation-cua-driver.md) owns driver promotion. Its [Stage 0 report](2026-12-01-octopus-desktop-operation-cua-driver-stage0-report.md) measured a controls snapshot at 134.6 ms with Cua and 2,297.7 ms with `agent-desktop`. Those readings exclude model and task time. Measure them again on the installed candidate. The targets below are proposed pilot criteria.

| Stage | Deliverable and owner | Condition to proceed |
| --- | --- | --- |
| P0 · Local control | Runtime and packaging teams qualify Cua, the signed helper, lease and interruption in isolated [test windows](../../packages/experimental/desktop-operation/tests/stage0/benign-fixture.swift). Check which permissions text guidance, image capture and takeover detection each require. | Extend the [installed Mac checks](../../scripts/verify-desktop-operation-macos-installed.mjs) to cover granted, denied and revoked permissions, crash cleanup, two sessions and two displays. Verify delivery-time checks separately. Missing support blocks editing. |
| P1a · Guide me | Product and client teams deliver the entry, native bar, click-through marks and text fallback. | Demonstrate the form and a local TextEdit document. At least 4 of 5 first-time users complete the guided task and find Stop without coaching. No target input from Octopus. |
| P1b · Do it for me | Runtime and client teams enable individual edits for allowlisted app versions and fields. | Pass the interruption tests below. For each eligible control, independently verify at least 29 of 30 uninterrupted edits in disposable local drafts with zero incorrect writes. Require product review of both modes. Enable crops only after privacy tests pass. |
| P2 · Optional research | Provider team compares push-to-talk, then live audio and video, against P1 on the same tasks. | Require a supported provider, explicit capture and cost controls, a replay and retention design, and measurable task improvement before proposing release. No private protocol, bundled media runtime or remote desktop control. |

### Release tests and rollback

- **Control.** Interrupt at least 100 trials at each point, before confirmation, after approval but before delivery, and after delivery but before acknowledgment. Vary human input, focus, window position and field identity. Test keyboard confirmation, duplicate clicks and late requests after resume. Compare event order with independent app logs. Require zero wrong targets, duplicate writes, unapproved actions or new deliveries after revocation. Count earlier submissions separately.
- **Isolation and privacy.** In a real plugin composition, test both modes, the advanced preset, `standard`, restored sessions, IM and cloud. Seed synthetic private text in a second window and protected fields. Inspect outbound requests, attachments, session export and logs for leaks. Add [keyless replay cases](../testing.md) for guidance, denial, interruption, uncertain outcomes and text-only fallback. Replay must launch no helper.
- **Speed and reliability.** Compare full accessibility summaries with incremental updates over at least 30 runs per task and variant on the same machine, model and inputs. Report completion rate, median and 95th percentile time to first hint, observation, model response, action, verification and total duration, plus human wait, token use and image bytes. Target at most 100 ms at the 95th percentile from receipt of local takeover input to revocation. Any incorrect write blocks assisted editing.
- **Distribution.** Extend the [desktop bundle verifier](../../scripts/verify-desktop-bundle.sh) to check signatures, installer size against the existing budget, offline startup and cleanup. Keep Windows disabled until its [installed checks](../../scripts/verify-desktop-operation-windows.mjs) cover equivalent behavior. Record application, driver, model and OS versions with each result.

Disable editing immediately on a control failure. Disable both modes on a data leak or loss of stop capability. Revoke live grants, drain helpers and preserve the user’s work and history. Never reroute a blocked task into the advanced preset. Re-enable only after reproducing the failure and passing the installed regression on the affected platform.
