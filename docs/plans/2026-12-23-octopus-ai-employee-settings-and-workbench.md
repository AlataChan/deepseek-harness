# Octopus AI employee settings and workbench

English | [中文](2026-12-23-octopus-ai-employee-settings-and-workbench.zh.md)

## Summary

**Draft for product and engineering review.** Give each AI employee one place to see what they do, change how they work and start a conversation. Ship local configuration first (P0), then add a workbench for real tasks and decisions (P1) and organization collaboration (P2). P0 must work without an organization, messaging account or server.

Use [Orca’s creation flow](https://orca.dev/docs/bots), [grouped settings](https://github.com/stablyai/orca/blob/b190085c1612b83ddd8bc1aaab1307de7e3b231b/src/renderer/src/components/bots/settings-view/BotSettingsRoot.tsx) and [shared settings view](https://github.com/stablyai/orca/blob/b190085c1612b83ddd8bc1aaab1307de7e3b231b/src/renderer/src/components/bots/settings-view/BotSettingsView.tsx) as design references. Implement the interactions with Octopus components, portraits and services. Keep the existing home page, ordinary chat default and separate entries for an individual employee, a standing team with a saved roster and an ad hoc team formed during a conversation.

## P0 · Configure an employee

A project manager chooses **AI员工 → 新建AI员工 → 文书助理**, names the employee 林溪 and writes “整理项目记录，起草周报”. The creation screen shows the proposed model before saving. After creation, the manager selects **开始对话**, chooses the project folder and sees 林溪 in the composer before sending. From chat, the manager can change the model for this conversation and later reopen the directory to verify that 林溪’s default stayed the same.

| Entry | What the user sees | What changes |
| --- | --- | --- |
| Directory | Saved portraits, names and responsibilities. Keep team management, organization employees and archived records reachable. | Selecting an employee opens their settings without starting a session or loading a model for inference. |
| New employee | Blank, document, data or communications template. Show name, portrait, one-line responsibility and model. Expand instructions on demand. | Templates prefill editable text only. Create once on explicit confirmation. Cancel leaves no record, permission, schedule or conversation. |
| Employee settings | Portrait, name, responsibility and **开始对话** above grouped rows. Each row shows its current value and opens one focused editor. | **职责与指令** edits the profile, **默认模型** selects its provider and model, **员工记忆** opens the employee’s memory list. Show **工作位置** as guidance for folder selection at chat launch. |
| Chat details | The same settings in a narrow drawer, with **仅本次对话** clearly separated from employee defaults. | Setting or clearing the override affects only the bound conversation. Back returns to the same chat with its unsent draft intact. |

Keep existing publication actions available from the directory. Omit workbench counters, schedule controls, channel status and tool switches until the owning service can supply employee-specific data. The preview’s job title and responsibility map to one responsibility field. P0 adds no employee schema, session event or parallel bot store.

### Implementation order

1. **Creation and updates.** Extend [the directory](../../packages/experimental/client-ui-assistants/src/client/AssistantDirectory.tsx) and [client wiring](../../packages/experimental/client-ui-assistants/src/client/mount.ts) to pass the chosen `defaultModel` through `createProfile` and select the returned profile by ID. When no explicit model is chosen, describe the [registry](../../packages/experimental/assistant-registry/src/index.ts) behavior as using the current app selection at creation. Display the returned value. Do not promise ongoing synchronization. Keep an unavailable saved model visible and offer retry or explicit replacement.
2. **Shared settings.** Extract one settings component from [the detail drawer](../../packages/experimental/client-ui-assistants/src/client/AssistantDetailDrawer.tsx) for the directory and [chat header](../../packages/experimental/client-ui-assistants/src/client/AssistantConversationHeader.tsx). Share field editors, validation and save logic. Let each entry own width, back navigation and available actions. Keep the existing memory editor, model picker and `assistants.detail.actions` contribution. Use localized strings, shared controls and theme tokens.
3. **Safe edits.** Pass the revision displayed when editing began to `updateProfile` through both callers and enforce it in the [catalog](../../packages/experimental/assistant-registry/src/catalog.ts) and any supported in-memory path. Save changed fields only. On conflict retain the draft, show the latest values and require explicit reconciliation. Discard late responses for another employee. Refresh the directory, selector and header from confirmed writes. Preserve independent memory revisions, archive rules, team references and active model requests.
4. **Conversation launch.** Reuse [workspace selection and session binding](../../packages/experimental/client-ui-assistants/src/client/conversation-launch.ts). Preserve an eligible blank session, open a fresh session for a different identity and navigate only after binding succeeds. Cancellation creates no session. A failed bind leaves the user in place with a retry action. Keep fixed team seat models and coordinator-following behavior intact.

## P1 · Workbench and recurring work

Add **工作台** alongside **员工配置**. Show **等你确认** first, then active tasks, recent results and scheduled work. Each item opens its source conversation or authorized run. A failed query shows retry with the last confirmed data marked stale. Stop refreshing when the view closes. Opening the page must never resume a dormant session or start a task.

| Delivery order | Ownership and prerequisite | Acceptance evidence |
| --- | --- | --- |
| P1a · Activity | Build a read-only view from verified employee and session bindings. Keep [clarifications](../../packages/experimental/session-decisions/README.md) separate from tool approvals. Delegate responses to the owning UI. | Two employees with identical names see distinct work. A resolved or expired request disappears after refresh. Reopening a stale item cannot submit a second answer. |
| P1b · Schedules | Define an explicit employee binding for [local schedules](../../packages/schedule/schedule/README.md). Keep [organization schedules](../../packages/experimental/desktop-im/src/client/CloudSchedulesSection.tsx) scoped to their authorized project and destination. Leave unbound schedules in their existing manager. | Preview time zone, next run, execution location and destination before enabling. Test pause, resume, restart, revoked access and archived employees. Block ambiguous runs and duplicate delivery. |
| P1c · Access | Show effective tools, skills, execution location and messaging routes only when the owner can verify them. Link to [IM settings](../../packages/experimental/desktop-im/README.md) for pairing. | Distinguish connected, routed and authorized. A connected account alone grants no employee access. Verify Feishu and DingTalk separately. Defer WeChat until an employee route is supported and tested. |

## P2 · Organization and team collaboration

Extend [organization publishing](2026-12-02-octopus-cloud-onboarding-and-member-publishing.md) with a per-employee view of the active release, audience and available channels. Keep the local draft separate from the deployed copy. Show approval or direct publication according to organization policy. Never transfer private memory, credentials or local folder access with a template.

Start delegation through [standing teams](../../packages/experimental/agent-team/README.md). Record requester, assignee, task, permitted inputs and result destination. Recheck access at handoff and delivery. Require an explicit choice before sharing a result. Verify revocation between those steps, cross-organization isolation and a single result after retry before enabling wider employee-to-employee delegation.

## Release criteria and recovery

- **P0 behavior.** Test the full project-manager example, blank creation, duplicate submission, unavailable models, conflicting edits from both entries, independent memory, cancelled folder selection and binding failure. Reopen after restart and verify the saved identity and actual model used. Cover ordinary chat, archived employees and standing teams in regression tests.
- **Design and integration.** Obtain product review of both entries in Chinese and English, light and dark themes, narrow windows, keyboard navigation and Chinese text composition. Update affected package documentation and keyless recorded-session snapshots. Run focused client and registry tests, per-file coverage, type checks and client localization checks.
- **Distribution.** Keep changes in the existing [pinned overlays](../../scripts/desktop-profile-plugins.json) and their owning services. Leave official desktop shell, desktop bundle and companion product logic unchanged. Verify the packaged plugin dependencies, build the arm64 DMG and test both a clean installation and an upgrade with existing employees. Record the build, screenshots and observed results for each released stage.
- **Recovery.** Ship P0 independently. Restore the prior client overlay if launch, editing or model selection regresses, preserving profile IDs and data. Before P1 or P2 adds durable bindings, document compatibility and a way to suspend new dispatches without deleting schedules, duplicating sends or losing pending decisions.
