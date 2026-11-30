---
description: "Answer the pinned Open Artifact Product Library over the native desktop transport."
kind: "package-bundle"
---

# @deepseek-ai/dsh-experimental-desktop-product-library

English | [中文](README.zh.md)

## Summary

The `productLibrary` Remote lets the native desktop WebView use the pinned `dsh-open-artifact` Product Library. It maps named operations to the bundle's own Host routes and answers them in-process.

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

The desktop profile seeder pins this Host-only bundle. It activates only in the desktop companion composition (`desktopStartup`) and stays inert until the user enables `dsh-open-artifact`; then `productLibrary/request` answers `list`, `updates`, `changelog`, `open`, `preview`, `update`, `delete`, `restore`, `thumbnail` and `saveThumbnail`. `maxResponseBytes`, `maxThumbnailBytes` and `timeoutMs` bound each call.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Maintainer details — click to expand</summary>

The desktop WebView CSP admits only the IPC transport, so the pinned client cannot fetch its same-origin routes. The build-time adapter in `scripts/desktop-plugin-adapters/open-artifact.mjs` sends each route as one named operation through `__DSH_TRANSPORT__`. Over the Typert wire codec, generated `z.object` decoding strips unrecognized object keys before `resolveProductLibraryRoute` validates the operation, rejects cross-operation fields, malformed keys and oversize decoded thumbnails, builds a fixed route path on a never-contacted in-process origin, and dispatches it through `ctx.connection.createSharedFetchHandler('/api')`; direct calls to `resolveProductLibraryRoute` also reject unknown keys. Only the routes `dsh-open-artifact` registered can answer; an absent route reports `productLibrary/unavailable`. When `open` requests `viewer: 'browser'`, the Host validates that Open Artifact's own response URL targets `http://127.0.0.1:<port>/a/<id>` without credentials before handing it to the system browser without a shell. Client cancellation and `timeoutMs` are forwarded on `Request.signal` and also enforced independently across waiting for headers, reading or disposing the response body, and local viewer handoff, terminating with `productLibrary/timeout` or caller cancellation even when a pinned route ignores `Request.signal`. Late route answers are discarded without opening a viewer or delivering success. Mutating operations are never auto-retried, and a timeout or cancellation does not claim that the upstream daemon rolled back a write it accepted before cutoff.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

[Desktop profile plugin adapters](../../../scripts/desktop-plugin-adapters/open-artifact.mjs)

-----

<a id="model-experience"></a>
## Model Experience

None, as Product Library calls come from the desktop UI and never reach a model request.

#### KV Cache effect

No effect.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Library change events, agent `host.open` requests and shell commands have no named operation; in the native WebView the panel refreshes on demand and does not follow those streams.

-----

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Maintainer details — click to expand</summary>

None.

</details>
