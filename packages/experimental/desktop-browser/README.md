---
description: "macOS arm64 desktop browser-operation overlay: platform-gated preset registration, lazy first-use dependency preparation Remote, Hero and composer entries, task templates, and tool cards."
kind: "package-bundle"
---

# @deepseek-ai/dsh-experimental-desktop-browser

English | [中文](README.zh.md)

## Summary

`@deepseek-ai/dsh-experimental-desktop-browser` integrates the read-only [`browser-operation`](../browser-operation/README.md) capability into Octopus_DSH without altering `dsh-desktop-app`, `apps/desktop`, or the default `standard` assistant. On `darwin-arm64`, the Host service exposes the `desktopBrowser` Typert Remote namespace, mounts `browserOperation` on demand without auto-downloading binaries at startup, and registers the opt-in `browser-operation` preset from `preset.cordis.yml`. On unsupported platforms (`win32`, `linux`, `darwin-x64`), both the preset and download paths stay disabled and report an explicit `unsupported` status.

## Table of Contents

- [Architecture and Platform Gating](#architecture-and-platform-gating)
- [Client Entry Points and Templates](#client-entry-points-and-templates)
- [Config](#config)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

-----

<a id="architecture-and-platform-gating"></a>
## Architecture and Platform Gating

The package separates Host orchestration from Client presentation via the dual-face `dsh.bundle.patch` (`cordis.patch.yml`) and `dsh.client` manifest entries. The macOS arm64 DMG includes a compressed copy of the pinned `agent-browser` CLI and requires a locally installed Chrome or Edge. On explicit first-use preparation, the overlay stages and verifies the bundled CLI without a network download. Source and Web installations can acquire the pinned artifact over HTTPS. The browser-operation runtime owns SHA-256 verification, atomic staging, cancellation, and retry.

<a id="client-entry-points-and-templates"></a>
## Client Entry Points and Templates

The Client contributes the localized **网页操作** entry to both `conversation.hero.capabilities.item` and `conversation.input.left` so users can open the modal from either the blank Home screen or an existing active conversation. Launching a task from a mutable blank default session switches it to `browser-operation` while keeping custom model selections intact; launching from a started session or restricted preset (`minimal`, `ptc`, `data-agent`) opens a fresh `browser-operation` session in the same workspace without modifying restricted presets. Two built-in task templates cover public information collection (`web_search`/`web_fetch` first, B1 browser only for JS-rendered pages) and local application draft preparation (strictly local files; zero clicks, logins, uploads, or online form submission). Keyed `tool.call.toolview` cards render raw `browser_*` blocks, authorized screenshot attachments, and inline `NEED_SETUP` preparation/retry actions.

<a id="config"></a>
## Config

```yaml
- id: desktop-browser
  name: '@deepseek-ai/dsh-experimental-desktop-browser'
  config:
    enabled: true
    platformOverride: ''
    browserOperation: {}
```

`platformOverride` accepts empty string (real host `process.platform` and `process.arch`) or `<platform>-<arch>` for platform-gating verification. `browserOperation` forwards validated settings into the underlying `@deepseek-ai/dsh-experimental-browser-operation` runner.

<a id="model-experience"></a>

## Model Experience

### Template requests and browser tools

#### What the model sees

The template puts the user's criteria in the Session request. The `browser-operation` preset supplies the tools and guidance, and dependency preparation status appears in the desktop panel.

#### Token effect

The first request includes the template's inputs and task rules. The desktop panel adds no tool schemas.

#### KV Cache effect

Preparation progress leaves model requests and tool definitions in the active preset unchanged.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Only macOS `arm64` with a local Google Chrome or Microsoft Edge installation is qualified in this release; Windows, Linux, and `darwin-x64` report honest unavailable states when queried.
- Mirror URL selection UI and standalone downloadable browser archives remain deferred from this release.

<a id="dev-note"></a>

### Dev Note

<details>
<summary>Maintainer notes</summary>

The macOS bundle check exercises staging from a clean runtime directory with downloads blocked.

</details>
