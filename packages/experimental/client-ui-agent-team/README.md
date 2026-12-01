---
description: "Use and debug the experimental Web Agent Teams roster, shared task board, and teammate navigation panel."
kind: "package-bundle"
---

# @deepseek-ai/dsh-experimental-client-ui-agent-team

English | [中文](README.zh.md)

## Summary

This package adds a Team roster action to the Web conversation header (Chinese trigger「团队协作」, English「Team」, brand subtitle Agent Team) and the three institution-standing squads on the blank-session Hero. Users inspect members, manage the shared task board, and open durable teammate conversations; opening a Hero squad creates or reuses that squad's Lead Session and provisions the baked-in seats once, rather than spawning a team per topic. It reads Team state through `ctx.remote.agentTeams` and ships only in the experimental source-checkout Web profile; official releases exclude it.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Install the package through [`@deepseek-ai/dsh-experimental-agent-team-profile`](../agent-team-profile/README.md) after the stable Web bundle and the Host-side Agent Teams profile. The Web Client loader mounts the `/client` export; the root Host export is inert, and the package has no user configuration fields.

octopus_DSH desktop also seeds this package from [scripts/desktop-profile-plugins.json](../../../scripts/desktop-profile-plugins.json). Its `cordis.patch.yml` is the dual-face desktop bundle document: it disables the overlapping global continuable-child controls, inserts the Host Team service and tools, then inserts this package so the Client half mounts. Headless and source Web keep using `agent-team-profile` instead of this seed path.

### Dispatch a standing institution squad

The Hero row occupies `conversation.hero.agentTeam` and lists the Document, Case, and Comms squads. Selecting a squad starts a new task session in the selected workspace and forwards the active blank Hero session so the new Lead inherits its selected provider, model, and reasoning effort. When no workspace is selected, the Host gives the task a private temporary directory. Open earlier tasks from the owning workspace’s session list. Seats without an explicit route default to Follow coordinator; saved fixed or legacy routes remain visible with explicit per-seat and squad-level recovery back to Follow coordinator, and unavailable-route rejections expand Roster seats directly to the recovery controls. Member details display the next route (including reasoning effort when present) and, when available, the last route actually used.

### Inspect and navigate the roster

Opening the panel calls `agentTeams/view`. Roster rows show member labels, runtime status, model, and diagnostics. The room, roster, handoff feed, and task owner controls follow the current workbench language for built-in institution roles. Custom names and the identifiers used for assignment remain as saved. Selecting a healthy teammate refreshes the existing direct-child catalog and opens the ordinary `{ parentSessionId, childSessionId, mode: 'continuable' }` address. History and later human prompts continue through the stable addressed-subagent conversation path; this package adds no Team-specific address field.

The Team Room places real roster members around an illustrated jade table. Choose Coastal, Daylight, or Night in the room. The three scenes share the same seats and inward-facing characters around the main table, with one portrait for the actual coordinator. The room saves the scene selection locally. Little Green Whale appears in Coastal. Select a seat to see that member’s current status, model, role, and open tasks. In Coastal, the background and characters move at different depths as the pointer crosses the room and settle back when it leaves. Click a seat to bring it closer and click it again to restore the wide view. The room and system reduced-motion settings suppress both effects. The panel appears beside the room at desktop widths and below it in narrow docks. Seats use durable member IDs, so renaming, polling, or reopening preserves positions during the browser session. New members reuse vacancies and larger rosters use additional tables. Local WebP assets ship in the Client bundle. Saved-team seats show their actual availability even before execution. TeamTopology and teamRoomCopy serve both live and saved teams.

The room shows up to three recent interaction routes with a compact handoff feed, without message bodies or inferred delivery acknowledgements. Running members have a highlighted nameplate while visible. Coastal seats show work in progress and completed tasks. An observed change from unfinished to completed briefly highlights the owner’s badge. Historical completion badges remain static. Only newly observed message edges animate, for 2.6 seconds across ordinary refreshes. Historical messages, task dependencies and idle members remain static. Local and system reduced-motion preferences suppress movement without hiding state. The illustrated seats, member details, live and saved rosters, and handoff feed use the same character for each member. A completion banner appears only when all non-deleted tasks are complete and every member is idle; the summary action follows the task controls.

Opening or explicitly revealing the dock positions the execution view once. Polling and manual refreshes retain the user's scroll position so the task controls and summary remain reachable.

### Manage the task board

The task board shows task identity, owner, blockers, readiness, advisory write scopes, and overlap warnings. A user can create, edit, assign or unassign, complete, reopen, and delete tasks through `agentTeams/createTask` and `agentTeams/updateTask`. Every update sends the displayed revision, and create or update rejections remain explicit business results.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The Client export mounts the generated `ctx.remote.agentTeams` contribution from [`@deepseek-ai/dsh-experimental-agent-team/remote`](../agent-team/README.md), then registers its locale dictionaries, the conversation-header dock, and the Hero institution row through Cordis effects. Disposing the plugin fiber removes those registrations.

Starting a create or update invalidates older refreshes. Success reloads the complete Team view so every task's derived fields stay current. A `team-task-conflict` result displays a stale-state notice only after that reload succeeds; a reload failure remains visible instead. Editing task text or scopes and changing dependencies use two sequential compare-and-set mutations because the Team service exposes them as separate actions.

| File | Role |
|---|---|
| [`src/client/mount.ts`](src/client/mount.ts) | Generated Remote, locale, navigation, and slot registrations |
| [`src/client/InstitutionSquads.tsx`](src/client/InstitutionSquads.tsx) | Hero standing-squad cards |
| [`src/client/TeamAction.tsx`](src/client/TeamAction.tsx) | Roster and task-board interaction state |
| [`src/client/locales.ts`](src/client/locales.ts) | English and Chinese panel copy |
| [`src/index.ts`](src/index.ts) | Inert Host entry |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Agent Teams Web profile](../agent-team-profile/README.md) — the source-checkout bundle that mounts this Client plugin.
- [Agent Teams service](../agent-team/README.md) — authoritative roster, task, and Remote behavior.
- [Conversation UI](../../client/ui-conversation/README.md) — the stable header slot and addressed-subagent navigation surface.
- [Experimental packages](../README.md) — incubation status and release exclusion.

-----

<a id="model-experience"></a>
## Model Experience

None, as this browser projection and task control surface registers no model-facing input.

#### KV Cache effect

No direct effect; the Team tools and ordinary conversation submission own any later model-visible use.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Snapshot refresh** — the open panel polls every 1.5 seconds and refreshes after mutations; it has no live event subscription or message-body timeline.
- **Ordinary child continuation** — a human message sent after navigation uses the stable addressed-subagent prompt path, not the Team peer mailbox.
- **Dock cannot spawn** — the header dock still cannot create, rename, delete, or interrupt teammates. Standing seats are provisioned from the Hero institution row. Write scopes remain advisory metadata.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>

**Runtime invariant:** No companion is published. RPC is authoritative and the package owns only one disposable slot registration.
