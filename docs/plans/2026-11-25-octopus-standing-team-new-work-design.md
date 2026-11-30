# New work and historical continuation for octopus_DSH standing teams

English | [中文](2026-11-25-octopus-standing-team-new-work-design.zh.md)

**Status**　Execution model selected. Each new task creates a fresh Lead and seats from the standing roster. The directory, model, and permission repair is a prerequisite. The IM pilot applies this design in its Stage 2. [Routing repair](2026-11-24-octopus-standing-team-routing.md) · [IM resident-agent plan](2026-11-28-octopus-im-resident-agents-and-multi-person-use.md)

## Current constraints

A standing team roster exists before the conversation. The original V1 design fixes one Lead and one workspace for a provisioned team, attaches the runtime Team ID and task board to that Lead session, and validates the original Lead when dispatching to an adopted squad. In the current worktree, `startInstitutionTask` is restricted to the three built-in `InstitutionSquadId` values and creates the Lead session before persisting its squad binding and provisioning seats. In addition, `maxActiveSubagents` bounds one continuable parent tree and does not throttle requests sharing a model provider account. [Original standing-team design](2026-10-12-persistent-assistants-and-teams-design.md) · [Dispatch validation](../../packages/experimental/assistant-registry/src/index.ts) · [Current task provisioning](../../packages/experimental/agent-team/src/index.ts) · [Subagent capacity](../../packages/subagent/subagent/README.md)

## Selected execution model and entry points

| Path | Selected behavior and requirements |
| --- | --- |
| New task | Identify the standing team by its stable roster ID. Reserve the task ID and Lead session ID with the authorized workspace and resolved seat routes before creating the Lead or seats. Record seat allocation progress under that task ID. Retry using the existing reservation and completed allocations. The Lead, seats, and task board belong to that task. |
| Continue prior work | Resolve the participant’s request to one authorized task before restoring its original Lead, seats and task board. If two tasks fit, offer their project and title and wait for a choice. A task number is a shortcut. Verify current requester, roster and workspace grants. Adopted legacy Leads remain accessible through authorized desktop history. IM continuation requires an IM task binding. |
| Workspace selection | The IM pilot authorizes one project workspace for one roster and checks it before provisioning. On the desktop, a new task uses the selected authorized workspace or an application-created private temporary directory when there is no selection. Preserve the original workspace of a task during continuation. |
| Concurrency and provider limits | Start the IM team pilot with one executing task per deployment and show queued status for additional tasks. Apply a separate request limit across the Lead and seats sharing a provider account. Verify two team tasks through the queue and bounded handling of a simulated `429` before raising concurrency. |
| Project group and Room | Bind the group to the roster. For group-originated work, deliver the group-readable result to that authorized group. A task commissioned in a DM remains private even when the roster also serves the group. In the desktop Team Room, an authorized participant selects that task by project, title and task number. The Room criteria below apply even when another task uses the same roster. |

## Stage 2 desktop Team Room

Use a read-only connection to the Linux host for IM tasks. Pair the participant’s desktop over an authenticated encrypted connection using a short-lived, single-use challenge confirmed in their verified Feishu DM. Bind it to the person, app, tenant and desktop connection. The service lists only that person’s authorized tasks and rechecks the person, project and task audience on every read. The host’s operator cookie confers no participant identity. Keep the runtime as the sole writer.

Use the existing Room renderer to show that task’s actual Lead, seats, assignments, progress and audience-approved result. Expose only those fields. Local transcript, workspace-file and editing actions stay on their existing local routes. With two tasks from the same roster, verify that switching selects the correct team and result. Close the desktop during execution, reopen it to the same task and compare with the checklist delivered in Feishu. Revoke access while the Room is open and verify that refresh clears the view and denies the next read. [Existing Team Room](../../packages/experimental/client-ui-agent-team/README.md)

## Follow-on desktop design

1. Extend task-keyed provisioning from the allowlisted pilot roster to managed `TeamDefinition` records. Preserve existing desktop history access.
2. Specify homepage draft submission, duplicate handling and workspace switching for the general desktop directory. Stage 2 already requires task selection for its allowlisted IM roster.
3. Specify authorization for one roster across multiple workspaces and which approved results a new task may consult.
