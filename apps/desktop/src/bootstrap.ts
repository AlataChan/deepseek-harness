/** Desktop WebView hello owner, bundle cache driver, and Client tree boot. */

import type { ClientTransportHooks } from '@deepseek-ai/dsh-client-connection/client'
import {
  ProcessTransport,
  type ProcessBridgePort,
} from '@deepseek-ai/dsh-client-connection-process/browser'
import {
  sendVsCodeFrame,
  VsCodeWireDecoder,
} from '@deepseek-ai/dsh-client-connection-process/codec'
import {
  VSCODE_CARRIER_PROTOCOL_VERSION,
  type ControlReadyFrame,
  type VsCodeCarrierFrame,
  type VsCodeWireRecord,
} from '@deepseek-ai/dsh-client-connection-process/protocol'
import type {
  ClientBundleRegistration,
  ClientModuleCreateOptions,
  ClientModuleLoaderTarget,
  ClientModuleSystem,
  DshWindow,
  WebBootGraph,
} from '@deepseek-ai/dsh-client-modules/client'

type WebBootBatchPhase = WebBootGraph['batches'][number]['phase']
import { AppWebEntry, type BootSeams } from '@deepseek-ai/dsh-client-web'
import {
  parseCachedBundleState,
  parseCarrierOpenState,
  parseResolvedRuntimeState,
  parseRuntimeConfigFields,
  type DesktopDownlinkEvent,
  type DesktopShellPort,
} from './harness-port.ts'
import { renderHome } from './home.ts'
import { attachSettingsButton, renderSettings, type RuntimeConfigFields } from './settings.ts'
import './desktop.css'

declare const __DSH_DESKTOP_RELEASE__: WebBootGraph['release']
const embeddedRelease = typeof __DSH_DESKTOP_RELEASE__ === 'undefined' ? undefined : __DSH_DESKTOP_RELEASE__

const CLIENT_MODULES_ID = '@deepseek-ai/dsh-client-modules'

/**
 * Default handshake deadline. A cold companion boot on Windows (profile
 * seeding plus module-graph import) can exceed one minute, so the deadline is
 * generous; a timeout reports a failed connection instead of bounding boot
 * time, and callers with a known-fast boot may inject a shorter one.
 */
export const DEFAULT_HANDSHAKE_TIMEOUT_MS = 120_000

let bootstrapStarted = false
let carrierOpened = false
let transport: ProcessTransport | undefined
let detachGraphTransport: (() => void) | undefined

interface ResolvedRuntimeState {
  nodePath: string
  packageRoot: string
  companionEntry: string
  runtimeVersion: string
  discoveryPath: string
}

/** Outcome of {@link bootDesktopClient}. */
export type DesktopBootResult =
  | { status: 'home'; reason: string }
  | { status: 'ready'; ready: ControlReadyFrame; generationId: string }

/** Injectable seams for tests. */
export interface BootDesktopOptions {
  /** Tauri or harness command port. */
  port: DesktopShellPort
  /** Application mount point. */
  root: HTMLElement
  /** `control/hello.extensionVersion` (the Tauri application version). */
  extensionVersion: string
  /** Build identity embedded in the desktop WebView; defaults to the packaged value. */
  pageRelease?: WebBootGraph['release']
  /** Hello locale. */
  locale?: string
  /** Handshake deadline. */
  handshakeTimeoutMs?: number
  /**
   * Construct the Client tree. Tests inject a spy; the product uses {@link AppWebEntry}.
   * @param root - mount point.
   * @param seams - loadBundle replacement.
   */
  createAppEntry?: (root: HTMLElement, seams: BootSeams) => { run(): Promise<void> }
  /**
   * Load one rewritten bundle URL.
   * @param url - cache `convertFileSrc` URL.
   */
  loadBundle?: (url: string) => Promise<void>
}

/** Direct native Rust administrator broker bridge (bypasses the Node companion completely). */
export interface DesktopAdminBrokerBridge {
  /** Probe OS-level administrator isolation (kernel peer-PID gate + native confirmation). */
  isolationStatus(): Promise<unknown>
  /** Read redacted metadata for an active in-memory administrator session (zero raw token). */
  sessionStatus(tenantId: string): Promise<unknown>
  /** Clear in-memory administrator session(s) from Rust RAM. */
  clearSession(tenantId?: string): Promise<void>
  /** Probe an SSH host's public key against the broker's dedicated `known_hosts`. */
  probeSshHostKey(host: string, port?: number): Promise<unknown>
  /** Pin a user-verified SSH host key into the broker's dedicated `known_hosts`. */
  trustSshHostKey(args: Record<string, unknown>): Promise<unknown>
  /** Execute restricted SSH administrator challenge verification through the kernel peer-PID proxy. */
  sshVerifyChallenge(args: Record<string, unknown>): Promise<unknown>
  /** Exchange a verified SSH challenge into an in-memory `AdminSession` held only in Rust RAM. */
  exchangeAdminSession(args: Record<string, unknown>): Promise<unknown>
  /** Execute a confirmed high-impact privileged administrator mutation through native confirmation. */
  privilegedRequest(args: Record<string, unknown>): Promise<unknown>
  /** Execute a read-only or non-destructive administration API call through the in-memory session. */
  adminApiRequest(args: Record<string, unknown>): Promise<unknown>
  /** Execute a confirmed non-host designated manager project-publication decision or reconciliation. */
  confirmProjectPublication(args: Record<string, unknown>): Promise<unknown>
  /** Execute a confirmed Phase D connector write decision or uncertain reconciliation. */
  confirmConnectorWrite(args: Record<string, unknown>): Promise<unknown>
  /** Execute a confirmed P2 designated project manager schedule mutation. */
  confirmProjectSchedule(args: Record<string, unknown>): Promise<unknown>
  /** Choose a local bootstrap login key in a native panel. */
  pickBootstrapIdentity(): Promise<unknown>
  /** Inspect a pinned Linux host and verify its organization service. */
  discoverLinux(args: Record<string, unknown>): Promise<unknown>
  /** Test or configure the cloud resident LLM model via native secure input. */
  cloudModel(args: Record<string, unknown>): Promise<unknown>
  /** Inspect, test, configure, or rotate the cloud resident web search credential via native secure input. */
  cloudWebSearch(args: Record<string, unknown>): Promise<unknown>
  /** Test, configure, or rotate the cloud Feishu ingress service via native secure input. */
  cloudFeishu(args: Record<string, unknown>): Promise<unknown>
  /** Test or configure the Linux DingTalk Stream listener via native secure input. */
  cloudDingTalk(args: Record<string, unknown>): Promise<unknown>
  /** Read redacted live transport and authorization health for a saved Linux connection. */
  savedLinuxStatus(args: Record<string, unknown>): Promise<unknown>
  /** Explicitly reconnect a saved Linux connection, clearing any prior manual disconnect. */
  reconnectSavedLinux(args: Record<string, unknown>): Promise<unknown>
  /** Replace an unavailable SSH key on a saved Linux connection via native file selection. */
  updateSavedLinuxKey(args: Record<string, unknown>): Promise<unknown>
  /** Upgrade an installed saved Linux server using the signed offline Linux package flow. */
  installSavedLinux(args: Record<string, unknown>): Promise<void>
  /** Renew the saved organization's Secure Enclave device session. */
  resumeSavedLinux(args: Record<string, unknown>): Promise<unknown>
  /** Stop automatic connection to an organization after leaving it. */
  disconnectSavedLinux(args: Record<string, unknown>): Promise<void>
  /** Confirm enrollment or renew the inspected administrator device session. */
  enrollLinux(args: { connectionId: string }): Promise<unknown>
  /** Execute restricted SSH deployment (`octopus-ssh-deploy`) and verify HTTPS after SSH closes. */
  sshInstall(args: Record<string, unknown>): Promise<unknown>
  installLinux(args: Record<string, unknown>): Promise<void>
}

/**
 * Reset one-shot flags. Product code must reload the document instead.
 */
export function resetDesktopBootstrapForTests(): void {
  bootstrapStarted = false
  carrierOpened = false
  transport?.dispose()
  transport = undefined
  detachGraphTransport?.()
  detachGraphTransport = undefined
  const win = globalThis as DshWindow & {
    __DSH_TRANSPORT__?: ClientTransportHooks
    __DSH_ADMIN_BROKER__?: DesktopAdminBrokerBridge
  }
  delete win.__ModuleLoader__
  delete win.__DSH_BOOT__
  delete win.__DSH_TRANSPORT__
  delete win.__DSH_ADMIN_BROKER__
}

function installModuleLoaderQueue(onCreate: (modules: ClientModuleSystem) => void): void {
  const win = globalThis as DshWindow
  if (win.__ModuleLoader__ !== undefined) {
    throw new Error('desktop bootstrap: window.__ModuleLoader__ is already installed; reload the WebView')
  }
  const pendingQueue: ClientBundleRegistration[] = []
  const target: ClientModuleLoaderTarget = {
    mode: 'queue',
    pendingQueue,
    load(registration) { pendingQueue.push(registration) },
    create(options) {
      if (target.mode !== 'queue') {
        throw new Error('client-modules: window.__ModuleLoader__.create called after module-system boot')
      }
      const index = pendingQueue.findIndex(registration => registration.id === CLIENT_MODULES_ID)
      const registration = pendingQueue[index]
      if (registration === undefined) {
        throw new Error(`client-modules: HTML did not preload ${CLIENT_MODULES_ID}/client.js`)
      }
      pendingQueue.splice(index, 1)
      const earlyRequire = (specifier: string): never => {
        throw new Error(
          `client-modules: ${CLIENT_MODULES_ID}/client.js requested external "${specifier}" before the module system existed`,
        )
      }
      earlyRequire.async = (specifier: string): Promise<never> => Promise.reject(new Error(
        `client-modules: ${CLIENT_MODULES_ID}/client.js requested async chunk "${specifier}" before the module system existed`,
      ))
      const exports = registration.factory(earlyRequire)
      const create = (exports as {
        createClientModuleSystem?: (
          next: ClientModuleLoaderTarget,
          loaded: { id: string; exports: Record<string, unknown> },
          createOptions: ClientModuleCreateOptions,
        ) => ClientModuleSystem
        apply?: unknown
      }).createClientModuleSystem
      if (typeof create !== 'function' || typeof (exports as { apply?: unknown }).apply !== 'function') {
        throw new Error(`client-modules: ${CLIENT_MODULES_ID}/client.js did not export the bootstrap module face`)
      }
      const modules = create(target, { id: registration.id, exports }, options)
      onCreate(modules)
      return modules
    },
  }
  win.__ModuleLoader__ = target
}

function installBootGraph(graph: WebBootGraph): void {
  ;(globalThis as DshWindow).__DSH_BOOT__ = graph
}

function createVerifiedBundleLoader(allowed: ReadonlySet<string>): (url: string) => Promise<void> {
  return async (url: string): Promise<void> => {
    if (!allowed.has(url)) throw new Error(`desktop WebView refused undeclared bundle URL ${url}`)
    await new Promise<void>((resolve, reject) => {
      const script = document.createElement('script')
      script.async = true
      script.src = url
      script.addEventListener('load', () => { script.remove(); resolve() }, { once: true })
      script.addEventListener('error', () => {
        script.remove()
        reject(new Error(`desktop WebView bundle ${url} failed to load`))
      }, { once: true })
      document.head.append(script)
    })
  }
}

function rewriteCachedGraph(
  ready: ControlReadyFrame,
  srcById: Map<string, string>,
): WebBootGraph {
  const phaseById = new Map<string, WebBootBatchPhase>()
  for (const batch of ready.graph.batches) {
    for (const id of batch.entries) phaseById.set(id, batch.phase)
  }
  const entries = ready.graph.entries.map((entry) => {
    const url = srcById.get(entry.id)
    if (url === undefined) throw new Error(`ready graph is missing a cached URL for ${entry.id}`)
    return { ...entry, url }
  })
  return {
    rev: ready.graph.rev,
    ...ready.graph.release === undefined ? {} : { release: ready.graph.release },
    entries,
    batches: entries.map(entry => ({
      phase: phaseById.get(entry.id) ?? 'application',
      url: entry.url,
      rev: entry.rev,
      entries: [entry.id],
    })),
  }
}

/**
 * Reject after `milliseconds` unless {@link cancel} runs first.
 * @param milliseconds - deadline.
 * @param message - rejection text.
 */
function delayReject(milliseconds: number, message: string): {
  promise: Promise<never>
  cancel(): void
} {
  let timer: ReturnType<typeof setTimeout> | undefined
  const promise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => { reject(new Error(message)) }, milliseconds)
  })
  return {
    promise,
    cancel() {
      if (timer !== undefined) clearTimeout(timer)
    },
  }
}

function createFrameWaiter(): {
  fail(error: Error): void
  push(frame: VsCodeCarrierFrame): void
  next(): Promise<VsCodeCarrierFrame>
} {
  const pending: VsCodeCarrierFrame[] = []
  const waiters: Array<{
    resolve: (frame: VsCodeCarrierFrame) => void
    reject: (error: Error) => void
  }> = []
  let failure: Error | undefined
  return {
    fail(error) {
      failure = error
      const waiter = waiters.shift()
      if (waiter !== undefined) waiter.reject(error)
    },
    push(frame) {
      const waiter = waiters.shift()
      if (waiter !== undefined) waiter.resolve(frame)
      else pending.push(frame)
    },
    next() {
      if (failure !== undefined) return Promise.reject(failure)
      const frame = pending.shift()
      if (frame !== undefined) return Promise.resolve(frame)
      return new Promise((resolve, reject) => { waiters.push({ resolve, reject }) })
    },
  }
}

function showHome(
  options: BootDesktopOptions,
  config: RuntimeConfigFields,
  reason: string,
): DesktopBootResult {
  const retry = async (): Promise<void> => {
    resetDesktopBootstrapForTests()
    await bootDesktopClient(options)
  }
  const openSettings = (next: RuntimeConfigFields, nextReason: string): void => {
    renderSettings(options.root, {
      port: options.port,
      reason: nextReason,
      config: next,
      onRetry: retry,
    })
  }
  renderHome(options.root, {
    reason,
    onStart: async () => {
      resetDesktopBootstrapForTests()
      const result = await bootDesktopClient(options)
      if (result.status === 'home') {
        const latest = parseRuntimeConfigFields(await options.port.invoke('runtime_get_config'))
        openSettings(latest, result.reason)
      }
    },
    onOpenSettings: () => { openSettings(config, reason) },
  })
  return { status: 'home', reason }
}

/**
 * Resolve the runtime, open one carrier, send hello, cache bundles, and mount the Client.
 * A failed resolve leaves the product home mounted instead of a setup form.
 * @param options - port, mount, and injectable seams.
 * @returns home when resolve is deferred; ready after the Client tree is constructed.
 */
export async function bootDesktopClient(options: BootDesktopOptions): Promise<DesktopBootResult> {
  if (bootstrapStarted) {
    throw new Error('desktop bootstrap is one-shot; reload the WebView to replace the carrier')
  }
  bootstrapStarted = true
  const locale = options.locale ?? 'en'
  let config: RuntimeConfigFields
  try {
    config = parseRuntimeConfigFields(await options.port.invoke('runtime_get_config'))
  } catch (error) {
    return showHome(options, {}, error instanceof Error ? error.message : String(error))
  }
  let resolved: ResolvedRuntimeState
  try {
    resolved = parseResolvedRuntimeState(await options.port.invoke('runtime_resolve'))
  } catch (error) {
    return showHome(options, config, error instanceof Error ? error.message : String(error))
  }
  const workspaceRoot = config.workspaceRoot
  if (workspaceRoot === undefined || workspaceRoot === '') {
    return showHome(options, config, 'workspaceRoot is not configured')
  }
  try {
    return await finishDesktopClient(options, { ...config, workspaceRoot }, resolved, locale)
  } catch (error) {
    return showHome(options, config, error instanceof Error ? error.message : String(error))
  }
}

/**
 * Open the carrier and mount the Client after resolve has already succeeded.
 * @param options - port, mount, and injectable seams.
 * @param config - persisted settings used for hello and Settings.
 * @param resolved - Node and companion paths from `runtime_resolve`.
 * @param locale - hello locale.
 * @returns ready after the Client tree is constructed.
 */
async function finishDesktopClient(
  options: BootDesktopOptions,
  config: RuntimeConfigFields & { workspaceRoot: string },
  resolved: ResolvedRuntimeState,
  locale: string,
): Promise<DesktopBootResult> {
  if (carrierOpened) {
    throw new Error('desktop bootstrap already opened a carrier in this document')
  }

  const decoder = new VsCodeWireDecoder()
  const handshake = createFrameWaiter()
  const recordListeners = new Set<(value: unknown) => void>()
  let handshaking = true
  const graphReceiver: { receive?: (frame: ControlReadyFrame) => void } = {}
  let pendingGraph: ControlReadyFrame | undefined
  let inbound: Promise<void> = Promise.resolve()
  let live = true
  detachGraphTransport = () => { live = false; decoder.dispose() }
  const downlink = options.port.createChannel((event: DesktopDownlinkEvent) => {
    if (event.event === 'closed') {
      handshake.fail(new Error(event.data.reason))
      return
    }
    if (event.event === 'child-exit') {
      handshake.fail(new Error(`companion exited before ready (code ${String(event.data.code)})`))
      return
    }
    let record: unknown
    try {
      record = JSON.parse(event.data.line)
    } catch (error) {
      handshake.fail(error instanceof Error ? error : new Error(String(error)))
      return
    }
    for (const listener of recordListeners) listener(record)
    inbound = inbound.then(async () => {
      if (!live) return
      const frame = await decoder.accept(record)
      if (frame === undefined) return
      if (handshaking) handshake.push(frame)
      else if (frame.type === 'control/ready') {
        if (graphReceiver.receive) graphReceiver.receive(frame)
        else pendingGraph = frame
      }
    }).catch((error: unknown) => {
      handshake.fail(error instanceof Error ? error : new Error(String(error)))
      if (!handshaking) console.error('desktop Client graph decode failed', error)
    })
  })
  const opened = parseCarrierOpenState(await options.port.invoke('carrier_open', { downlink }))
  carrierOpened = true

  const sendRecord = async (record: VsCodeWireRecord): Promise<void> => {
    await options.port.invoke('carrier_send', { line: JSON.stringify(record) })
  }
  await sendVsCodeFrame({
    type: 'control/hello',
    protocolVersion: VSCODE_CARRIER_PROTOCOL_VERSION,
    extensionVersion: options.extensionVersion,
    workspaceRoot: config.workspaceRoot,
    locale,
  }, sendRecord)

  const timeout = delayReject(
    options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS,
    'desktop companion handshake timed out',
  )
  const ready = await Promise.race([handshake.next(), timeout.promise]).finally(() => {
    timeout.cancel()
  })
  if (ready.type === 'control/error') {
    throw new Error(`${ready.code}: ${ready.message}`)
  }
  if (ready.type !== 'control/ready') {
    throw new Error(`Harness companion sent ${ready.type} before ready`)
  }
  if (ready.protocolVersion !== VSCODE_CARRIER_PROTOCOL_VERSION) {
    throw new Error(
      `Harness carrier protocol mismatch: extension ${String(VSCODE_CARRIER_PROTOCOL_VERSION)}, runtime ${String(ready.protocolVersion)}`,
    )
  }
  if (ready.runtimeVersion !== resolved.runtimeVersion) {
    throw new Error(
      `Harness runtime version mismatch: manifest ${resolved.runtimeVersion}, companion ${ready.runtimeVersion}`,
    )
  }
  // The shell version is independent; the graph and installed companion must name the same runtime.
  if (ready.graph.release !== undefined && ready.graph.release.version !== resolved.runtimeVersion) {
    throw new Error(
      `Host graph release version mismatch: manifest ${resolved.runtimeVersion}, graph ${ready.graph.release.version}`,
    )
  }
  const pageRelease = options.pageRelease ?? embeddedRelease
  if (pageRelease !== undefined && (ready.graph.release?.version !== pageRelease.version
    || ready.graph.release?.commit !== pageRelease.commit)) {
    throw new Error('Desktop WebView release differs from the companion; reload or reinstall the matching release')
  }
  handshaking = false

  const srcById = new Map<string, string>()
  const cachedRevisions = new Map<string, string>()
  for (const [index, location] of ready.bundles.entries()) {
    const cached = parseCachedBundleState(await options.port.invoke('cache_bundle', {
      sourcePath: location.sourcePath,
      sha256: location.sha256,
      graphRev: ready.graph.rev,
      index,
      id: location.id,
    }))
    srcById.set(location.id, cached.src)
    cachedRevisions.set(`${location.id}@${location.rev}`, cached.src)
  }
  const graph = rewriteCachedGraph(ready, srcById)
  let modules: ClientModuleSystem | undefined
  installModuleLoaderQueue((created) => { modules = created })
  installBootGraph(graph)
  const allowedUrls = new Set(graph.entries.map(row => row.url))
  const loadBundle = options.loadBundle ?? createVerifiedBundleLoader(allowedUrls)
  const bootstrap = graph.entries.find(entry => entry.id === CLIENT_MODULES_ID)
  if (bootstrap === undefined) throw new Error(`desktop boot graph is missing ${CLIENT_MODULES_ID}`)
  await loadBundle(bootstrap.url)

  const port: ProcessBridgePort = {
    maxLogicalRpcBytes: ready.maxLogicalRpcBytes,
    send: sendRecord,
    subscribe(listener) {
      recordListeners.add(listener)
      return () => { recordListeners.delete(listener) }
    },
  }
  const processTransport = new ProcessTransport(port)
  transport = processTransport
  const hooks: ClientTransportHooks = {
    fetch: (input, init) => processTransport.fetch(input, init),
    openStream: (endpoint, payload, signal) => processTransport.openStream(endpoint, payload, signal),
    loadBundle,
    ownsHost: true,
  }
  ;(globalThis as { __DSH_TRANSPORT__?: ClientTransportHooks }).__DSH_TRANSPORT__ = hooks
  const adminBroker: DesktopAdminBrokerBridge = {
    isolationStatus: () => options.port.invoke('admin_broker_isolation_status'),
    sessionStatus: (tenantId: string) => options.port.invoke('admin_broker_session_status', { tenantId }),
    clearSession: async (tenantId?: string) => {
      await options.port.invoke('admin_broker_clear_session', tenantId !== undefined ? { tenantId } : {})
    },
    probeSshHostKey: (host: string, port?: number) => options.port.invoke(
      'admin_broker_ssh_host_key_probe',
      port !== undefined ? { host, port } : { host },
    ),
    trustSshHostKey: (args: Record<string, unknown>) => options.port.invoke('admin_broker_ssh_trust_host_key', { args }),
    sshVerifyChallenge: (args: Record<string, unknown>) => options.port.invoke('admin_broker_ssh_verify_challenge', { args }),
    exchangeAdminSession: (args: Record<string, unknown>) => options.port.invoke('admin_broker_exchange_admin_session', { args }),
    privilegedRequest: (args: Record<string, unknown>) => options.port.invoke('admin_broker_privileged_request', { args }),
    adminApiRequest: (args: Record<string, unknown>) => options.port.invoke('admin_broker_admin_api', { args }),
    confirmProjectPublication: (args: Record<string, unknown>) => options.port.invoke('admin_broker_confirm_project_publication', { args }),
    confirmConnectorWrite: (args: Record<string, unknown>) => options.port.invoke('admin_broker_confirm_connector_write', { args }),
    confirmProjectSchedule: (args: Record<string, unknown>) => options.port.invoke('admin_broker_confirm_project_schedule', { args }),
    pickBootstrapIdentity: () => options.port.invoke('admin_broker_pick_bootstrap_identity'),
    discoverLinux: (args: Record<string, unknown>) => options.port.invoke('admin_broker_discover_linux', { args }),
    cloudModel: args => options.port.invoke('admin_broker_cloud_model', { args }),
    cloudWebSearch: args => options.port.invoke('admin_broker_cloud_web_search', { args }),
    cloudFeishu: args => options.port.invoke('admin_broker_cloud_feishu', { args }),
    cloudDingTalk: args => options.port.invoke('admin_broker_cloud_dingtalk', { args }),
    savedLinuxStatus: args => options.port.invoke('admin_broker_saved_linux_status', { args }),
    reconnectSavedLinux: args => options.port.invoke('admin_broker_reconnect_saved_linux', { args }),
    updateSavedLinuxKey: args => options.port.invoke('admin_broker_update_saved_linux_key', { args }),
    installSavedLinux: async (args) => { await options.port.invoke('admin_broker_install_saved_linux', { args }) },
    resumeSavedLinux: args => options.port.invoke('admin_broker_resume_saved_linux', { args }),
    disconnectSavedLinux: async (args) => { await options.port.invoke('admin_broker_disconnect_saved_linux', { args }) },
    enrollLinux: ({ connectionId }) => options.port.invoke('admin_broker_enroll_linux', { connectionId }),
    sshInstall: (args: Record<string, unknown>) => options.port.invoke('admin_broker_ssh_install', { args }),
    installLinux: async (args: Record<string, unknown>) => { await options.port.invoke('admin_broker_install_linux', args) },
  }
  ;(globalThis as { __DSH_ADMIN_BROKER__?: DesktopAdminBrokerBridge }).__DSH_ADMIN_BROKER__ = adminBroker
  const seams: BootSeams = { loadBundle }
  options.root.replaceChildren()
  const createAppEntry = options.createAppEntry
    ?? ((root, next) => new AppWebEntry(root, next))
  const entry = createAppEntry(options.root, seams)
  await entry.run()
  let cacheIndex = ready.bundles.length
  let syncing = false
  graphReceiver.receive = (snapshot) => {
    pendingGraph = snapshot
    if (syncing) return
    syncing = true
    void (async () => {
      while (live && pendingGraph) {
        const next = pendingGraph
        pendingGraph = undefined
        if (!modules) throw new Error('desktop Client module system was not created')
        if (next.runtimeVersion !== ready.runtimeVersion || next.protocolVersion !== ready.protocolVersion) {
          throw new Error('desktop Client graph runtime or protocol changed')
        }
        if (next.graph.release?.version !== ready.graph.release?.version
          || next.graph.release?.commit !== ready.graph.release?.commit) {
          await modules.entries.sync(next.graph)
          continue
        }
        const nextUrls = new Map<string, string>()
        for (const location of next.bundles) {
          const key = `${location.id}@${location.rev}`
          let src = cachedRevisions.get(key)
          if (!src) {
            const cached = parseCachedBundleState(await options.port.invoke('cache_bundle', {
              sourcePath: location.sourcePath, sha256: location.sha256,
              // All snapshots belong to this carrier's asset-protocol generation.
              graphRev: ready.graph.rev, index: cacheIndex++, id: location.id,
            }))
            src = cached.src
            cachedRevisions.set(key, src)
          }
          nextUrls.set(location.id, src)
        }
        if (!live) return
        const updated = rewriteCachedGraph(next, nextUrls)
        for (const row of updated.entries) allowedUrls.add(row.url)
        await modules.entries.sync(updated)
      }
    })().catch((error: unknown) => { console.error('desktop Client graph synchronization failed', error) })
      .finally(() => {
        syncing = false
        if (live && pendingGraph) graphReceiver.receive?.(pendingGraph)
      })
  }
  if (pendingGraph) graphReceiver.receive(pendingGraph)
  attachSettingsButton(options.root, { port: options.port, config })
  return { status: 'ready', ready, generationId: opened.generationId }
}
