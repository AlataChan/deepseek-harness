# On-demand Pi Coding Agent integration for octopus_DSH

English | [中文](2026-11-23-octopus-pi-runner.zh.md)

**Status**　Third review draft. Product work depends on Stage 0 validating process isolation, official installation, and the single-key route.

## Scope and user flow

The first release adds only Pi Coding Agent and targets macOS arm64. DSH remains the default execution engine and owns task assignment and closure. Codex retains its existing read-only review entry point. Claude Code, OpenCode, OpenClaw, Hermes, new messaging channels, and managed hosting are outside this proposal. The existing `pi-ai` adapter continues to route DSH model requests. [Desktop external review](../../packages/experimental/desktop-operation/README.md) · [Model adapter](../../packages/llm/llm-pi-ai/README.md)

Pi lets DSH delegate bounded read-only tasks on demand while DSH continues to coordinate the team and Codex provides independent review.

## Engine roles and handoff

| Engine | Responsibility | Handoff |
| --- | --- | --- |
| **DSH** | Execute ordinary tasks and coordinate the team. Break down work, assign executors, and own workspaces, permissions, task status, and results. | Validate deliverables and evidence. Revise, reassign, or close the task against its original criteria. |
| **Codex** | Independently review DSH or Pi output with read-only access. In the first release, the user explicitly invokes the existing review entry point. | Review findings return through the existing conversation. Automated review, version binding, status, and review history require a later proposal. |
| **Pi Coding Agent** | Execute one task on demand with defined inputs, scope, and outputs. | Return results through existing one-shot subagent delegation. DSH retains ownership of the team task. |

## First-release Pi entry point

The user enables Pi from Desktop Settings under Agents and Pi delegation. The confirmation dialog asks permission to use the existing DeepSeek API key with Pi on the official DeepSeek route. Host stores the consent and its permitted route in the current desktop profile's persistent settings. The settings record contains authorization metadata. The existing credential service retains the key. Turning the feature off revokes consent. Validate the effective DeepSeek route before enablement. If it uses a custom `DEEPSEEK_BASE_URL` or another non-official endpoint, show “Pi currently supports the official DeepSeek API. Switch to the official endpoint to enable Pi.” Recheck authorization and the effective route before dispatch.

Enablement registers the one-shot `delegate_to_pi` tool in eligible DSH sessions. The model calls it when the user explicitly asks for Pi. Use the existing tool execution path for authorization, dispatch, and result logging. Desktop settings control registration and consent. Pi is a one-shot delegation. Standing team seats continue using providers with cross-turn continuation.

The originating session's tool record stores the invocation and result. The existing subagent list uses the run ID to identify a successfully started delegation. Users locate the invocation from the session where the team task started. The invocation also traces pre-start failures. Task descriptions remain user managed. Reuse existing task, subagent, and session records. The acceptance task reads a selected directory and produces an inventory of files and configuration dependencies. The user can separately ask Codex to review it. [Existing one-shot delegation tool](../../packages/subagent/tool-subagent/README.md) · [Subagent catalog](../../packages/subagent/subagent/src/index.ts)

## Integration and distribution

| Design area | First-release decision |
| --- | --- |
| Provider and packaging | Add `dsh-subagent-pi` through the existing subagent registry. Reuse managed subprocesses, credential scrubbing, executable configuration, and result logging. Include the provider through `desktop-profile-plugins.json` and ship the feature disabled by default. The DMG carries the adapter code. Put settings, consent, and error copy in the existing locale dictionaries. [Codex provider](../../packages/subagent/subagent-codex/README.md) · [Desktop plugin manifest](../../scripts/desktop-profile-plugins.json) |
| Install and runtime | In Stage 0, check whether an official standalone macOS arm64 asset is available for the proposed pinned release. Verify its digest, signing, notarization, and operation without system Node. If that route fails, review reuse of a compatible bundled desktop runtime or pause the feature. After validation, detect installed versions and link to the applicable official instructions. [Official Pi installation](https://docs.pi.dev/latest/quickstart) · [Releases](https://github.com/earendil-works/pi/releases) |
| Models and credentials | Pin the validated official DeepSeek route and model. For each dispatch, resolve the authorized key through the existing credential service, scrub the environment, and inject only `DEEPSEEK_API_KEY` for the current Pi process. Reject dispatch with a clear reason when consent, key, or the official route is missing. Isolate configuration and verify that the key stays out of arguments, disk, logs, and results. [Pi provider authentication](https://docs.pi.dev/latest/providers) |
| File access | In Stage 0, use a dedicated Seatbelt test policy with a read allowlist for the approved workspace and listed runtime, system, and per-run configuration paths. Deny other reads by default. Deny credential directories even when they fall inside the selected workspace. Test strict read-only first. If Pi needs to write, allow writes only in a private directory exclusive to that delegation. Route temporary and mutable files there and remove the directory after the process tree exits. Keep the workspace and other paths read-only or inaccessible. Deny requests for wider access and disable prompts or fallbacks that relax the sandbox. The existing general read-only policy restricts writes alone. Verify Pi's isolation separately. [Existing Seatbelt policy](../../packages/sandbox/sandbox-local/src/profiles.ts) |
| Pi launch options | Use `--tools read,grep,find,ls`, `--no-session`, `--no-context-files`, `--no-extensions`, `--no-skills`, `--no-prompt-templates`, and `--no-mcp`. Isolate global and project configuration and verify that project environment files cannot override the model endpoint or credential. Marker text from project, ancestor, and global `AGENTS.md` files must stay out of automatically loaded model context. [Pi command-line documentation](https://docs.pi.dev/latest/cli) |
| Cancellation and results | Reuse existing one-shot outcomes and process cleanup. Reclaim the process tree after completion, cancellation, timeout, and Desktop shutdown. Persist model-visible results through the tool record. Keep uncertain outcomes for review and let the user choose whether to retry. |

## Stages and acceptance

| Stage | Work and passing criteria |
| --- | --- |
| 0 · Prerequisites | On clean macOS arm64, test the official Pi CLI in one-shot JSON mode without production code changes. Verify installation with no system Node, Homebrew, or user Pi configuration. In a synthetic workspace, require successful workspace reads and OS denial of workspace writes and out-of-allowlist access. Test direct access and symlinks to synthetic `~/.ssh`, `~/.aws`, and marker files outside the workspace. If scratch is required, writes must succeed only in the current run's directory and leave no residue after exit. Simulated requests for wider access must be denied without a relaxation prompt. Inspect model context and credential isolation. Verify the authorized real DeepSeek route separately. If file isolation fails, pause and return to scope review. Begin implementation only once installation, credentials, isolation, and numerical criteria pass. |
| 1 · Provider and entry point | Implement the provider, settings consent, and existing delegation tool wiring. Use a controllable fake Pi executable for successful JSON output, protocol failure, timeout, and cancellation. Verify separately that missing dependencies, consent, or credentials prevent process launch. Add a keyless recorded-session snapshot covering the user request for Pi, model tool call, logged result, and subagent record. Verify traceability after reopening and history readability with Pi disabled. |
| 2 · Installed acceptance | Install the signed DMG and verify first launch, ordinary DSH use, and existing Codex review without Pi installed. Install Pi through the validated official route, grant consent in settings, and request the read-only inventory in a session. Verify cancellation, consent revocation, replay after restart, and the custom DeepSeek endpoint message. Check the DMG for the provider and its configuration, package size, and idle processes. [Desktop locale verification](../../scripts/verify-client-ui-i18n.ts) |

## Stage 0 thresholds

These proposed first-release thresholds are for review. Measure one Pi task at a time with the pinned release and the same synthetic project.

| Metric | Passing condition |
| --- | --- |
| On-demand download and install | Total download to a usable installation ≤ 150 MiB. Additional installed footprint ≤ 300 MiB, including required dependencies. |
| Startup latency | Use an isolated Stage 0 test configuration with a loopback model service and synthetic credentials to exclude public network variation. Keep this override test-only and pin the production route to the official DeepSeek endpoint. Across 10 cold process starts, each must reach the first parseable model response event within 5 seconds. Record real model connectivity separately. |
| Memory | Combined peak RSS of Pi and its descendants ≤ 512 MiB during one inventory task. |
| Idle and cleanup | Zero resident Pi processes at first launch, stable idle, or after task completion. Reap the process tree within 10 seconds of cancellation or timeout. |
| Default package | Record the existing signed DMG baseline in Stage 0. In Stage 2, compare with the same build configuration, require a ≤ 2 MiB DMG increase attributable to Pi, and verify zero Pi or dedicated Pi runtime files in the package. |

## Candidates for later evaluation

| Project | Capability to study | Integration cost and when to revisit |
| --- | --- | --- |
| **Hermes Agent** | Persistent memory, skill updates from task experience, background review, and scheduled work. Useful for recurring roles that improve over time, such as a weekly nonprofit program briefing. [Memory and approval](https://hermes-agent.nousresearch.com/docs/user-guide/features/memory) · [Scheduled tasks](https://hermes-agent.nousresearch.com/docs/user-guide/features/cron) | A full role brings a separate runtime and independent memory and skill stores. Team use requires ownership, cross-project access, and approval rules. If institutions need reviewed continuous learning, compare it against DSH's existing memory and skill features. |
| **OpenClaw** | Gateway routes multiple channel accounts to agents through bindings. Agents can have separate workspaces and sessions. Useful for existing international messaging workflows, such as assigning work by Slack channel. [Channel directory](https://docs.openclaw.ai/channels) · [Multi-agent routing](https://docs.openclaw.ai/multi-agent) | A full Gateway integration adds service operations, message retries, identity mapping, and access configuration. Workspace isolation depends on sandbox settings. When a new channel is required, compare a direct connector with connecting to an existing OpenClaw Gateway. |

## First-release review decisions

1. Dispatch one task at a time as a one-shot delegation. Team seats retain their existing cross-turn execution.
2. Detect an existing installation and link to official installation instructions once the no-system-Node path and single-key route pass validation.
3. Use the read-only inventory scenario. Review file writes, automated review, and persistent seat assignment separately.
