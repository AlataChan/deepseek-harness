---
name: cua-driver
description: >
  Operate local macOS and Windows desktop windows through supervised Cua Driver
  MCP accessibility tools (`mcp__cua-driver__*`) with background-first targeting,
  `element_token` selection, and `verify_state` verification. Use when the
  `desktop-operation` preset is active and the user asks to inspect or interact
  with a desktop application window.
---

# cua-driver

Cua Driver tools are mounted under `mcp__cua-driver__<tool>` for this `desktop-operation` session only. One exclusive lease guards the shared desktop across sessions; another concurrent session is refused with `SHARED_DESKTOP_LEASE_HELD`.

## Observe, act, and verify loop

1. **Discover the target application and window first.** Call `mcp__cua-driver__list_apps` and `mcp__cua-driver__list_windows` with `on_screen_only: true` and explicit window title matching. On macOS, unfiltered window lists can surface off-screen empty-title `CGWindow` entries ahead of the visible window.
2. **Read fresh accessibility state before acting.** Call `mcp__cua-driver__get_window_state` on the exact target window. Pass either `target` or the legacy `pid` / `window_id` fields; never combine them in one call.
3. **Prefer `element_token` over raw coordinates.** Act on `element_token` values returned by the latest `get_window_state` snapshot for that window. Any new snapshot of that window invalidates its earlier `element_token` values.
4. **Stay background-first and never steal focus silently.** Keep background delivery enabled so the user's frontmost window is not disturbed. When a custom-drawn, canvas, or Electron control refuses background accessibility delivery, report that refusal clearly instead of retrying in the foreground or moving the physical cursor without explicit user permission.
5. **Execute actions sequentially and verify state.** Pinned `cua-driver 0.28.0` does not provide inline `run_steps` batching (`replay_trajectory` is only for pre-recorded trajectory directories). Run one `element_token` action at a time (`click`, `set_value`, `type_text`, `press_key`, `scroll`, `select`), then confirm the result with `mcp__cua-driver__verify_state` on indexed actionable controls (such as `AXTextField` or UIA interactive controls, not unindexed static labels) or a fresh `get_window_state`.
6. **Inspect live state after cancellation or timeout.** Completed input is not rolled back if a tool call is cancelled or times out. Re-read `get_window_state` before deciding whether to retry, because repeating an action can click, type, or toggle twice.

## Text-only and multimodal routes

- **Text-only models (such as `DeepSeek-V4-Pro`):** Set `include_screenshot: false` on `get_window_state` and complete discovery, action, and `verify_state` verification from the AX / UIA accessibility tree alone. If a tool returns an image on a text-only route, the MCP bridge substitutes an `[image unavailable: ...]` diagnostic while preserving structured text.
- **Image-capable models (such as `DeepSeek-V4.1-Flash`):** Keep `include_screenshot: false` for routine accessibility work and request screenshots (`include_screenshot: true` or `screenshot`) only when visual layout disambiguation is needed. Admitted screenshots arrive as durable attachments without raw base64 history bloat.

## Safety and platform boundaries

- **Forbidden tools:** Never call `mcp__cua-driver__install_ffmpeg` or `mcp__cua-driver__check_for_update`. Never attach `mcp__cua-driver__browser_*` tools to personal logged-in browser profiles.
- **macOS TCC permissions:** Call `mcp__cua-driver__check_permissions` only with `prompt: false` when diagnosing access. Never attempt to edit TCC databases. If Accessibility (`辅助功能`) or Screen Recording (`屏幕录制`) is missing, instruct the user in Chinese to enable them in「系统设置 → 隐私与安全性」，and note that Octopus must be restarted after granting「屏幕录制」.
- **Windows UIPI boundary:** Non-elevated Octopus cannot inspect or control Administrator-elevated windows or UAC secure prompts due to Windows User Interface Privilege Isolation (UIPI). Report UIPI refusals clearly in Chinese rather than retrying.
