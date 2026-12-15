// @vitest-environment jsdom
/**
 * Authentic full-stack Desktop Phase B inbox regressions mounting the shipped Client plugin
 * (`packages/experimental/desktop-im/src/client/index.ts` -> `ImSettings` -> `ResidentPublishPanel`
 * -> `CloudProjectPublicationInboxSection` + `window.__DSH_ADMIN_BROKER__` native Tauri string-IPC
 * bridge) against a spawned Host fixture running real `CloudPublishStore`, real loopback TLS 1.3
 * `ResidentAdminTlsServer`, and real SQLite-backed `CloudProjectPublicationService`.
 *
 * Covers:
 * - B1: Authentic Tauri primitive string rejections (user cancellation, pre-network broker checks,
 *   and `ACTION_PROOF_EXPIRED`) preserved verbatim without falling back to `cloudActionError`.
 * - B2: Authentic `client/index.ts` `CloudRpcActionError` metadata preservation (`code`, `details`),
 *   zero redundant reloads for pre-mutation local/transport errors, and authoritative inbox reload
 *   for post-confirmation broker transport loss, post-commit follow-up dispatch failure, and
 *   `dispatchExisting` lost responses.
 * - B3: Org-wide `cloud-tab-project-pub-badge` preserved across initial mount, non-pending filters,
 *   and close/reopen; filter disabled and ignored while an action is in flight; out-of-order slow
 *   filter responses discarded cleanly.
 * - Retained Astra & Carbon controls: early expiry (`409 PUBLICATION_EXPIRED` + `expired` filter),
 *   early and post-challenge concurrent reconciliation (`409 INVALID_STATE_TRANSITION`), and
 *   `403 AUDIENCE_UNRESOLVED` -> `approval_suspended` -> recovery -> single approved send.
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { request as httpRequest } from 'node:http'
import { resolve } from 'node:path'
import { z } from 'zod'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { apply, inject } from '../src/client/index.ts'
import { ImSettings, type ImSettingsActions } from '../src/client/ImSettings.tsx'
import { en } from '../src/client/locales.ts'

const HOST_FIXTURE = resolve(import.meta.dirname, 'fixtures/phase-b-inbox-fullstack-host.ts')

const readyBannerSchema = z.object({
  ready: z.literal(true),
  port: z.number().int().positive(),
})

const serializedErrorSchema = z.object({
  name: z.string(),
  message: z.string(),
  code: z.string().optional(),
  details: z.unknown().optional(),
})

const rpcEnvelopeSchema = z.union([
  z.object({ ok: z.literal(true), result: z.unknown() }),
  z.object({ ok: z.literal(false), error: serializedErrorSchema }),
])

const apiRpcResultSchema = z.union([
  z.object({ ok: z.literal(true), value: z.unknown() }),
  z.object({
    ok: z.literal(false),
    error: z.object({
      code: z.string(),
      message: z.string(),
      details: z.record(z.string(), z.unknown()),
    }),
  }),
])

const pubIdResultSchema = z.object({ publicationId: z.string() })
const stateResultSchema = z.object({ state: z.string() })
const countResultSchema = z.object({ count: z.number().int() })
const brokerPostResultSchema = z.object({ statusCode: z.number().int(), body: z.unknown() })
const brokerConfirmArgsSchema = z.object({
  endpointUrl: z.string(),
  path: z.string(),
  body: z.record(z.string(), z.unknown()),
})

type ApiRpcResult = z.infer<typeof apiRpcResultSchema>
type ConfirmHandler = (args: z.infer<typeof brokerConfirmArgsSchema>) => Promise<unknown>
type ApiInterceptor = (
  method: string,
  args: Record<string, unknown>,
  forward: (overrideMethod?: string, overrideArgs?: Record<string, unknown>) => Promise<ApiRpcResult>,
) => Promise<ApiRpcResult>

interface RunningHostFixture {
  rpc(payload: Record<string, unknown>): Promise<unknown>
  callApi(method: string, args: Record<string, unknown>): Promise<ApiRpcResult>
  close(): Promise<void>
}

interface SignalGate {
  readonly promise: Promise<undefined>
  resolve(): void
}

function createSignalGate(): SignalGate {
  let release!: () => void
  const promise = new Promise<undefined>((res) => {
    release = () => { res(undefined) }
  })
  return { promise, resolve: release }
}

function rejectTauriString(message: string): Promise<never> {
  return new Promise<never>((_resolve, reject) => {
    // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- Tauri 2 IPC rejects with a bare Rust String.
    reject(message)
  })
}

function buildSanitizedChildEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_USE_ENV_PROXY: '0' }
  delete env.HTTP_PROXY
  delete env.http_proxy
  delete env.HTTPS_PROXY
  delete env.https_proxy
  delete env.ALL_PROXY
  delete env.all_proxy
  return env
}

function postLocalRpc(port: number, payload: Record<string, unknown>): Promise<unknown> {
  return new Promise((resolveReq, rejectReq) => {
    const body = JSON.stringify(payload)
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path: '/rpc',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
        },
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', chunk => chunks.push(chunk as Buffer))
        res.on('end', () => {
          try {
            const parsed = rpcEnvelopeSchema.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')))
            if (parsed.ok) {
              resolveReq(parsed.result)
              return
            }
            const err = Object.assign(new Error(parsed.error.message), {
              name: parsed.error.name,
              ...(parsed.error.code !== undefined ? { code: parsed.error.code } : {}),
              ...(parsed.error.details !== undefined ? { details: parsed.error.details } : {}),
            })
            rejectReq(err)
          } catch (parseErr) {
            rejectReq(parseErr instanceof Error ? parseErr : new Error(String(parseErr)))
          }
        })
      },
    )
    req.on('error', rejectReq)
    req.end(body)
  })
}

async function stopChildProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  await new Promise<void>((resolveExit) => {
    const timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL')
      }
    }, 3_000)
    timer.unref()
    child.once('exit', () => {
      clearTimeout(timer)
      resolveExit()
    })
    child.kill('SIGTERM')
  })
}

async function startHostFixture(): Promise<RunningHostFixture> {
  const child = spawn(process.execPath, ['--import', 'tsx/esm', HOST_FIXTURE], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: buildSanitizedChildEnv(),
  })

  const stderrChunks: string[] = []
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk: string) => stderrChunks.push(chunk))

  const banner = await new Promise<z.infer<typeof readyBannerSchema>>((resolveReady, rejectReady) => {
    let stdoutBuf = ''
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      rejectReady(new Error(
        `Host fixture exited before ready (code=${String(code)}, signal=${String(signal)}): ${stderrChunks.join('')}`,
      ))
    }
    child.once('error', rejectReady)
    child.once('exit', onExit)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      stdoutBuf += chunk
      const nl = stdoutBuf.indexOf('\n')
      if (nl === -1) return
      const line = stdoutBuf.slice(0, nl).trim()
      child.off('exit', onExit)
      try {
        resolveReady(readyBannerSchema.parse(JSON.parse(line)))
      } catch (err) {
        rejectReady(err instanceof Error ? err : new Error(String(err)))
      }
    })
  })

  return {
    rpc: payload => postLocalRpc(banner.port, payload),
    callApi: async (method, args) => apiRpcResultSchema.parse(await postLocalRpc(banner.port, { op: 'callApi', method, args })),
    close: async () => {
      await postLocalRpc(banner.port, { op: 'shutdown' }).catch(() => undefined)
      await stopChildProcess(child)
    },
  }
}

function isImSettingsInjected(value: unknown): value is { readonly actions: ImSettingsActions } {
  return typeof value === 'object' && value !== null && 'actions' in value && typeof value.actions === 'object' && value.actions !== null
}

function installWindowBroker(
  host: RunningHostFixture,
  getConfirmOverride: () => ConfirmHandler | null,
): void {
  const unsupported = (): Promise<never> => Promise.reject(new Error('unexpected native broker call'))
  const rawBroker = {
    cloudModel: unsupported,
    cloudWebSearch: unsupported,
    cloudFeishu: unsupported,
    cloudDingTalk: unsupported,
    savedLinuxStatus: () => Promise.resolve(null),
    reconnectSavedLinux: unsupported,
    updateSavedLinuxKey: unsupported,
    installSavedLinux: unsupported,
    resumeSavedLinux: unsupported,
    disconnectSavedLinux: unsupported,
    pickBootstrapIdentity: unsupported,
    discoverLinux: unsupported,
    installLinux: unsupported,
    enrollLinux: unsupported,
    isolationStatus: () => Promise.resolve({ isolated: true, platform: 'macos', mechanism: 'keychain' }),
    sessionStatus: () => Promise.resolve(null),
    clearSession: () => Promise.resolve(),
    probeSshHostKey: unsupported,
    trustSshHostKey: unsupported,
    sshVerifyChallenge: unsupported,
    exchangeAdminSession: unsupported,
    privilegedRequest: unsupported,
    adminApiRequest: unsupported,
    sshInstall: unsupported,
    confirmProjectPublication: async (rawArgs: Record<string, unknown>) => {
      const parsed = brokerConfirmArgsSchema.parse(rawArgs)
      const override = getConfirmOverride()
      if (override !== null) {
        return override(parsed)
      }
      return brokerPostResultSchema.parse(await host.rpc({
        op: 'brokerPost',
        endpointUrl: parsed.endpointUrl,
        path: parsed.path,
        body: parsed.body,
      }))
    },
  }
  Reflect.set(globalThis, '__DSH_ADMIN_BROKER__', rawBroker)
}

async function mountAuthenticDesktopClient(
  host: RunningHostFixture,
  options: {
    readonly interceptApi?: ApiInterceptor
    readonly onConfirmOverride?: () => ConfirmHandler | null
  } = {},
) {
  installWindowBroker(host, options.onConfirmOverride ?? (() => null))
  const ctx = new Context()
  await ctx.plugin(SlotRegistry)
  const slots = ctx.get('slots') as SlotRegistry
  const locale = new LocaleRuntime(ctx)
  locale.setLocale('en')
  ctx.provide('locale', locale)
  ctx.provide('uiWorkspace', { pickDirectory: vi.fn(), openSession: vi.fn() })

  const listProjectPubCalls: Array<Record<string, unknown>> = []
  const rpcCall = async (
    _endpoint: string,
    method: string,
    payload: { readonly args?: Record<string, unknown> },
  ): Promise<ApiRpcResult> => {
    const args = payload.args ?? {}
    if (method === 'desktopIm/listCloudProjectPublications') {
      listProjectPubCalls.push(args)
    }
    const forward = (overrideMethod?: string, overrideArgs?: Record<string, unknown>) =>
      host.callApi(overrideMethod ?? method, overrideArgs ?? args)
    if (options.interceptApi) {
      return options.interceptApi(method, args, forward)
    }
    return forward()
  }
  ctx.provide('connection', { rpc: { call: rpcCall } })

  slots.register({
    name: 'root',
    children: {
      'settings.section': { kind: 'list', scope: 'root' },
      'shell.overlay': { kind: 'list', scope: 'root' },
    },
  } as never, () => null)

  const plugin = ctx.plugin({ inject, apply })
  await plugin

  const entry = slots.entries('settings.section')[0]
  if (!entry) throw new Error('expected settings.section registration from desktop-im/client')
  const injected = entry.inject?.()
  if (!isImSettingsInjected(injected)) throw new Error('expected ImSettingsActions on settings.section')

  const t = locale.bind('desktop-im')
  const renderSettings = () => render(<ImSettings actions={injected.actions} t={t} />)

  return {
    actions: injected.actions,
    listProjectPubCalls,
    renderSettings,
    dispose: async () => {
      await plugin.dispose().catch(() => undefined)
      await ctx.fiber.dispose().catch(() => undefined)
      Reflect.deleteProperty(globalThis, '__DSH_ADMIN_BROKER__')
    },
  }
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  cleanup()
  Reflect.deleteProperty(globalThis, '__DSH_ADMIN_BROKER__')
  while (cleanups.length > 0) {
    await cleanups.pop()?.().catch(() => undefined)
  }
})

describe('Authentic Desktop Phase B full-stack inbox (client/index.ts + Tauri string IPC + CloudPublishStore + TLS 1.3)', () => {
  it('enforces B1 Tauri string preservation, B2 stage-aware RPC reload boundaries, and B3 filter/badge/race/reopen consistency', async () => {
    const host = await startHostFixture()
    cleanups.push(() => host.close())

    let apiOverride: ApiInterceptor | null = null
    let confirmOverride: ConfirmHandler | null = null

    const client = await mountAuthenticDesktopClient(host, {
      interceptApi: (method, args, forward) => {
        if (apiOverride !== null) return apiOverride(method, args, forward)
        return forward()
      },
      onConfirmOverride: () => confirmOverride,
    })
    cleanups.push(() => client.dispose())

    const sentCount = async () => countResultSchema.parse(await host.rpc({ op: 'sentCount' })).count
    const pub1Id = pubIdResultSchema.parse(await host.rpc({
      op: 'createPending',
      clientRequestId: 'auth-b1-b2-b3-pub-1',
      summaryText: 'Authentic fullstack summary #1 citing guidelines.md.',
    })).publicationId

    // B3 (mount badge): ResidentPublishPanel hydrates org-wide badge BEFORE switching to projectPub tab.
    const view1 = client.renderSettings()
    await waitFor(() => {
      expect(screen.getByTestId('cloud-tab-project-pub-badge').textContent).toBe('1')
    })

    fireEvent.click(screen.getByTestId('cloud-tab-project-pub'))
    await waitFor(() => {
      expect(screen.getByTestId(`cloud-project-pub-approve-dispatch-${pub1Id}`).hasAttribute('disabled')).toBe(false)
    })

    // Type a decision note to verify cancellation does not discard user input or reload.
    fireEvent.change(screen.getByTestId(`cloud-project-pub-reason-${pub1Id}`), { target: { value: 'Holding for check' } })

    // B1.1: Authentic Tauri primitive `string` cancellation preserves exact diagnostic & skips redundant reload.
    const listCountBeforeCancel = client.listProjectPubCalls.length
    confirmOverride = () => rejectTauriString(
      'PROJECT_PUBLICATION_CONFIRMATION_CANCELLED: designated manager cancelled the native confirmation prompt',
    )
    fireEvent.click(screen.getByTestId(`cloud-project-pub-approve-dispatch-${pub1Id}`))
    await waitFor(() => {
      expect(screen.getByTestId('cloud-project-pub-error').textContent).toBe(
        'PROJECT_PUBLICATION_CONFIRMATION_CANCELLED: designated manager cancelled the native confirmation prompt',
      )
      expect(screen.getByTestId(`cloud-project-pub-approve-dispatch-${pub1Id}`).hasAttribute('disabled')).toBe(false)
    })
    expect(client.listProjectPubCalls).toHaveLength(listCountBeforeCancel)
    expect(screen.getByTestId<HTMLInputElement>(`cloud-project-pub-reason-${pub1Id}`).value).toBe('Holding for check')

    // B1.2: Authentic Tauri primitive `string` local precondition preserves text & skips redundant reload.
    confirmOverride = () => rejectTauriString(
      'TLS_TRUST_REQUIRED: caCertPem is required for pinned project publication confirmation',
    )
    fireEvent.click(screen.getByTestId(`cloud-project-pub-approve-dispatch-${pub1Id}`))
    await waitFor(() => {
      expect(screen.getByTestId('cloud-project-pub-error').textContent).toBe(
        'TLS_TRUST_REQUIRED: caCertPem is required for pinned project publication confirmation',
      )
      expect(screen.getByTestId(`cloud-project-pub-approve-dispatch-${pub1Id}`).hasAttribute('disabled')).toBe(false)
    })
    expect(client.listProjectPubCalls).toHaveLength(listCountBeforeCancel)

    // B1.3: Authentic Tauri primitive `string` ACTION_PROOF_EXPIRED preserves exact text AND reloads inbox!
    confirmOverride = () => rejectTauriString(
      'ACTION_PROOF_EXPIRED: project publication confirmation challenge has expired',
    )
    fireEvent.click(screen.getByTestId(`cloud-project-pub-approve-dispatch-${pub1Id}`))
    await waitFor(() => {
      expect(screen.getByTestId('cloud-project-pub-error').textContent).toBe(
        'ACTION_PROOF_EXPIRED: project publication confirmation challenge has expired',
      )
      expect(client.listProjectPubCalls).toHaveLength(listCountBeforeCancel + 1)
      expect(screen.getByTestId(`cloud-project-pub-approve-dispatch-${pub1Id}`).hasAttribute('disabled')).toBe(false)
    })
    confirmOverride = null

    // B2.1: Authentic client/index.ts RemoteError preservation for pre-mutation local/transport errors (0 reloads).
    const preMutationCases: Array<{
      readonly label: string
      readonly run: ApiInterceptor
      readonly expectedMessage: string
    }> = [
      {
        label: 'real unconfigured CloudPublishStore (desktopIm/cloud-not-configured)',
        run: (method, args, forward) => method === 'desktopIm/prepareCloudProjectPublicationBroker'
          ? forward('desktopIm/prepareCloudProjectPublicationBrokerUnconfigured', args)
          : forward(),
        expectedMessage: 'Configure the Linux resident service endpoint first',
      },
      {
        label: 'desktopIm/cloud-not-enrolled',
        run: async (method, _args, forward) => method === 'desktopIm/prepareCloudProjectPublicationBroker'
          ? { ok: false, error: { code: 'desktopIm/cloud-not-enrolled', message: 'Re-enroll device signing key first', details: {} } }
          : forward(),
        expectedMessage: 'Re-enroll device signing key first',
      },
      {
        label: 'TRANSPORT_ERROR (statusCode: 0)',
        run: async (method, _args, forward) => method === 'desktopIm/prepareCloudProjectPublicationBroker'
          ? {
            ok: false,
            error: {
              code: 'desktopIm/cloud-admin-rejected',
              message: 'connect ECONNREFUSED 127.0.0.1:8444',
              details: { code: 'TRANSPORT_ERROR', statusCode: 0 },
            },
          }
          : forward(),
        expectedMessage: 'connect ECONNREFUSED 127.0.0.1:8444',
      },
      {
        label: 'LOOPBACK_CONNECTION_REFUSED (localized cloudLoopbackUnavailable)',
        run: async (method, _args, forward) => method === 'desktopIm/prepareCloudProjectPublicationBroker'
          ? {
            ok: false,
            error: {
              code: 'desktopIm/cloud-admin-rejected',
              message: 'connect ECONNREFUSED 127.0.0.1:8444',
              details: { code: 'LOOPBACK_CONNECTION_REFUSED', statusCode: 0 },
            },
          }
          : forward(),
        expectedMessage: en.cloudLoopbackUnavailable,
      },
      {
        label: 'TIMEOUT (statusCode: 0)',
        run: async (method, _args, forward) => method === 'desktopIm/prepareCloudProjectPublicationBroker'
          ? {
            ok: false,
            error: {
              code: 'desktopIm/cloud-admin-rejected',
              message: 'Resident admin TLS request timed out after 10000ms',
              details: { code: 'TIMEOUT', statusCode: 0 },
            },
          }
          : forward(),
        expectedMessage: 'Resident admin TLS request timed out after 10000ms',
      },
      {
        label: 'TLS_PIN_MISMATCH (statusCode: 0)',
        run: async (method, _args, forward) => method === 'desktopIm/prepareCloudProjectPublicationBroker'
          ? {
            ok: false,
            error: {
              code: 'desktopIm/cloud-admin-rejected',
              message: 'TLS certificate fingerprint mismatch',
              details: { code: 'TLS_PIN_MISMATCH', statusCode: 0 },
            },
          }
          : forward(),
        expectedMessage: 'TLS certificate fingerprint mismatch',
      },
    ]

    const listCountBeforePreMutation = client.listProjectPubCalls.length
    for (const testCase of preMutationCases) {
      apiOverride = testCase.run
      fireEvent.click(screen.getByTestId(`cloud-project-pub-approve-dispatch-${pub1Id}`))
      await waitFor(() => {
        expect(screen.getByTestId('cloud-project-pub-error').textContent, testCase.label).toBe(testCase.expectedMessage)
        expect(screen.getByTestId(`cloud-project-pub-approve-dispatch-${pub1Id}`).hasAttribute('disabled')).toBe(false)
      })
      expect(client.listProjectPubCalls, testCase.label).toHaveLength(listCountBeforePreMutation)
    }
    apiOverride = null

    // B2.2: Post-confirmation broker transport loss (server actually committed /decide -> approved_queued,
    //       then Rust broker rejects with bare string TLS_TRANSPORT_ERROR) MUST preserve text AND reload to Approved!
    confirmOverride = async (parsed) => {
      const committed = brokerPostResultSchema.parse(await host.rpc({
        op: 'brokerPost',
        endpointUrl: parsed.endpointUrl,
        path: parsed.path,
        body: parsed.body,
      }))
      expect(committed.statusCode).toBe(200)
      return rejectTauriString('TLS_TRANSPORT_ERROR: connection reset while reading decide response')
    }
    fireEvent.click(screen.getByTestId(`cloud-project-pub-approve-only-${pub1Id}`))
    await waitFor(() => {
      expect(screen.getByTestId('cloud-project-pub-error').textContent).toBe(
        'TLS_TRANSPORT_ERROR: connection reset while reading decide response',
      )
      expect(screen.getByTestId(`cloud-project-pub-card-${pub1Id}`).textContent).toContain(en.cloudProjPubStateApproved)
      expect(screen.getByTestId(`cloud-project-pub-dispatch-${pub1Id}`).hasAttribute('disabled')).toBe(false)
      expect(screen.queryByTestId(`cloud-project-pub-approve-dispatch-${pub1Id}`)).toBeNull()
    })
    confirmOverride = null

    // B2.3: dispatchExisting local no-write precondition skips reload, whereas dispatchExisting transport loss
    //       (after server actually sends!) MUST reload inbox to Sent!
    const listCountBeforeLocalDispatch = client.listProjectPubCalls.length
    apiOverride = async (method, _args, forward) => method === 'desktopIm/dispatchCloudProjectPublication'
      ? { ok: false, error: { code: 'desktopIm/cloud-not-configured', message: 'Not configured locally', details: {} } }
      : forward()
    fireEvent.click(screen.getByTestId(`cloud-project-pub-dispatch-${pub1Id}`))
    await waitFor(() => {
      expect(screen.getByTestId('cloud-project-pub-error').textContent).toBe('Not configured locally')
      expect(screen.getByTestId(`cloud-project-pub-dispatch-${pub1Id}`).hasAttribute('disabled')).toBe(false)
    })
    expect(client.listProjectPubCalls).toHaveLength(listCountBeforeLocalDispatch)

    apiOverride = async (method, _args, forward) => {
      if (method === 'desktopIm/dispatchCloudProjectPublication') {
        const res = await forward()
        expect(res.ok).toBe(true)
        return {
          ok: false,
          error: {
            code: 'desktopIm/cloud-admin-rejected',
            message: 'Resident admin TLS request timed out after 10000ms',
            details: { code: 'TIMEOUT', statusCode: 0 },
          },
        }
      }
      return forward()
    }
    fireEvent.click(screen.getByTestId(`cloud-project-pub-dispatch-${pub1Id}`))
    await waitFor(() => {
      expect(screen.getByTestId('cloud-project-pub-error').textContent).toBe(
        'Resident admin TLS request timed out after 10000ms',
      )
      expect(screen.getByTestId(`cloud-project-pub-card-${pub1Id}`).textContent).toContain(en.cloudProjPubStateSent)
      expect(screen.queryByTestId(`cloud-project-pub-dispatch-${pub1Id}`)).toBeNull()
    })
    expect(await sentCount()).toBe(1)
    apiOverride = null

    // B2.4: Post-commit follow-up dispatch failure on Approve & dispatch (/decide succeeds 200 -> approved_queued,
    //       follow-up dispatch fails TRANSPORT_ERROR statusCode 0) MUST still reload card from Pending -> Approved!
    const pub2Id = pubIdResultSchema.parse(await host.rpc({
      op: 'createPending',
      clientRequestId: 'auth-b2-post-commit-pub-2',
      summaryText: 'Authentic fullstack summary #2 citing guidelines.md.',
    })).publicationId
    fireEvent.click(screen.getByTestId('cloud-project-pub-refresh-btn'))
    await waitFor(() => {
      expect(screen.getByTestId(`cloud-project-pub-approve-dispatch-${pub2Id}`).hasAttribute('disabled')).toBe(false)
      expect(screen.getByTestId('cloud-tab-project-pub-badge').textContent).toBe('1')
    })

    apiOverride = async (method, _args, forward) => method === 'desktopIm/dispatchCloudProjectPublication'
      ? {
        ok: false,
        error: {
          code: 'desktopIm/cloud-admin-rejected',
          message: 'connect ECONNREFUSED 127.0.0.1:8444',
          details: { code: 'TRANSPORT_ERROR', statusCode: 0 },
        },
      }
      : forward()
    fireEvent.click(screen.getByTestId(`cloud-project-pub-approve-dispatch-${pub2Id}`))
    await waitFor(() => {
      expect(screen.getByTestId('cloud-project-pub-error').textContent).toBe('connect ECONNREFUSED 127.0.0.1:8444')
      expect(screen.getByTestId(`cloud-project-pub-card-${pub2Id}`).textContent).toContain(en.cloudProjPubStateApproved)
      expect(screen.getByTestId(`cloud-project-pub-dispatch-${pub2Id}`).hasAttribute('disabled')).toBe(false)
      expect(screen.queryByTestId(`cloud-project-pub-approve-dispatch-${pub2Id}`)).toBeNull()
    })
    expect(await sentCount()).toBe(1)
    apiOverride = null

    // B3.1: Org-wide pending badge stays "1" even when filtered to 'sent', 'expired', or 'suppressed'!
    const pub3Id = pubIdResultSchema.parse(await host.rpc({
      op: 'createPending',
      clientRequestId: 'auth-b3-pending-pub-3',
      summaryText: 'Authentic fullstack summary #3 citing guidelines.md.',
    })).publicationId
    fireEvent.click(screen.getByTestId('cloud-project-pub-refresh-btn'))
    await waitFor(() => {
      expect(screen.getByTestId(`cloud-project-pub-approve-dispatch-${pub3Id}`).hasAttribute('disabled')).toBe(false)
      expect(screen.getByTestId('cloud-tab-project-pub-badge').textContent).toBe('1')
    })

    for (const nonPendingState of ['sent', 'expired', 'suppressed'] as const) {
      fireEvent.change(screen.getByTestId('cloud-project-pub-filter'), { target: { value: nonPendingState } })
      await waitFor(() => {
        expect(screen.getByTestId('cloud-project-pub-refresh-btn').hasAttribute('disabled')).toBe(false)
        if (nonPendingState === 'sent') {
          expect(screen.getByTestId(`cloud-project-pub-card-${pub1Id}`)).toBeTruthy()
          expect(screen.queryByTestId(`cloud-project-pub-card-${pub3Id}`)).toBeNull()
        } else {
          expect(screen.getByTestId('cloud-project-pub-empty')).toBeTruthy()
        }
        expect(screen.getByTestId('cloud-tab-project-pub-badge').textContent).toBe('1')
      })
    }

    // Return to All view.
    fireEvent.change(screen.getByTestId('cloud-project-pub-filter'), { target: { value: '' } })
    await waitFor(() => {
      expect(screen.getByTestId(`cloud-project-pub-approve-dispatch-${pub3Id}`).hasAttribute('disabled')).toBe(false)
      expect(screen.getByTestId('cloud-tab-project-pub-badge').textContent).toBe('1')
    })

    // B3.2: Held native confirmation prompt disables filter & ignores mid-flight filter changes without clearing busy
    //       or clobbering records across filters when released with a server conflict!
    const confirmEntered = createSignalGate()
    const confirmRelease = createSignalGate()
    confirmOverride = async (parsed) => {
      confirmEntered.resolve()
      await confirmRelease.promise
      // Advance clock past expiry so real server rejects 409 PUBLICATION_EXPIRED on /decide!
      await host.rpc({ op: 'advanceClock', deltaMs: 61_000 })
      return brokerPostResultSchema.parse(await host.rpc({
        op: 'brokerPost',
        endpointUrl: parsed.endpointUrl,
        path: parsed.path,
        body: parsed.body,
      }))
    }
    fireEvent.click(screen.getByTestId(`cloud-project-pub-approve-dispatch-${pub3Id}`))
    await confirmEntered.promise

    const filterSelect = screen.getByTestId<HTMLSelectElement>('cloud-project-pub-filter')
    expect(filterSelect.disabled).toBe(true)
    expect(screen.getByTestId('cloud-project-pub-refresh-btn').hasAttribute('disabled')).toBe(true)

    // Programmatic filter change during active action is ignored and cannot unlock controls mid-flight.
    fireEvent.change(filterSelect, { target: { value: 'sent' } })
    expect(filterSelect.value).toBe('')
    expect(filterSelect.disabled).toBe(true)
    expect(screen.getByTestId('cloud-project-pub-refresh-btn').hasAttribute('disabled')).toBe(true)

    confirmRelease.resolve()
    await waitFor(() => {
      expect(screen.getByTestId('cloud-project-pub-error').textContent).toContain('PUBLICATION_EXPIRED')
      expect(screen.getByTestId(`cloud-project-pub-card-${pub3Id}`).textContent).toContain(en.cloudProjPubStateExpired)
      expect(screen.queryByTestId(`cloud-project-pub-approve-dispatch-${pub3Id}`)).toBeNull()
      expect(screen.queryByTestId('cloud-tab-project-pub-badge')).toBeNull()
      expect(filterSelect.disabled).toBe(false)
    })
    confirmOverride = null

    // B3.3: Rapid out-of-order filter switches (slow 'expired' resolves AFTER fast 'sent' succeeds,
    //       then slow 'expired' rejects AFTER fast 'sent' succeeds) NEVER clobber 'sent' records or set errorMsg!
    const slowResolveGate = createSignalGate()
    apiOverride = async (method, args, forward) => {
      if (method === 'desktopIm/listCloudProjectPublications') {
        const filterObj = typeof args.filter === 'object' && args.filter !== null ? args.filter : null
        const stateVal = filterObj && 'state' in filterObj ? filterObj.state : undefined
        if (stateVal === 'expired') {
          await slowResolveGate.promise
        }
      }
      return forward()
    }
    fireEvent.change(filterSelect, { target: { value: 'expired' } })
    fireEvent.change(filterSelect, { target: { value: 'sent' } })
    await waitFor(() => {
      expect(screen.getByTestId(`cloud-project-pub-card-${pub1Id}`).textContent).toContain(en.cloudProjPubStateSent)
      expect(screen.queryByTestId(`cloud-project-pub-card-${pub3Id}`)).toBeNull()
      expect(screen.getByTestId('cloud-project-pub-refresh-btn').hasAttribute('disabled')).toBe(false)
    })
    slowResolveGate.resolve()
    await new Promise(res => setTimeout(res, 20))
    expect(screen.getByTestId(`cloud-project-pub-card-${pub1Id}`)).toBeTruthy()
    expect(screen.queryByTestId(`cloud-project-pub-card-${pub3Id}`)).toBeNull()

    const slowRejectGate = createSignalGate()
    apiOverride = async (method, args, forward) => {
      if (method === 'desktopIm/listCloudProjectPublications') {
        const filterObj = typeof args.filter === 'object' && args.filter !== null ? args.filter : null
        const stateVal = filterObj && 'state' in filterObj ? filterObj.state : undefined
        if (stateVal === 'expired') {
          await slowRejectGate.promise
          return {
            ok: false,
            error: { code: 'desktopIm/cloud-admin-rejected', message: 'Stale filter error should be ignored', details: { statusCode: 500 } },
          }
        }
      }
      return forward()
    }
    fireEvent.change(filterSelect, { target: { value: 'expired' } })
    fireEvent.change(filterSelect, { target: { value: 'sent' } })
    await waitFor(() => {
      expect(screen.getByTestId(`cloud-project-pub-card-${pub1Id}`)).toBeTruthy()
      expect(screen.getByTestId('cloud-project-pub-refresh-btn').hasAttribute('disabled')).toBe(false)
    })
    slowRejectGate.resolve()
    await new Promise(res => setTimeout(res, 20))
    expect(screen.queryByTestId('cloud-project-pub-error')).toBeNull()
    expect(screen.getByTestId(`cloud-project-pub-card-${pub1Id}`)).toBeTruthy()
    apiOverride = null

    // B3.4: Close/reopen while a list reload is in flight hydrates fresh authoritative state and org-wide badge cleanly.
    const pub4Id = pubIdResultSchema.parse(await host.rpc({
      op: 'createPending',
      clientRequestId: 'auth-b3-reopen-pub-4',
      summaryText: 'Authentic fullstack summary #4 citing guidelines.md.',
    })).publicationId
    const closeGate = createSignalGate()
    let gatedOnce = true
    apiOverride = async (method, _args, forward) => {
      if (method === 'desktopIm/listCloudProjectPublications' && gatedOnce) {
        gatedOnce = false
        await closeGate.promise
      }
      return forward()
    }
    fireEvent.click(screen.getByTestId('cloud-project-pub-refresh-btn'))
    view1.unmount()
    closeGate.resolve()
    apiOverride = null

    const view2 = client.renderSettings()
    await waitFor(() => {
      expect(screen.getByTestId('cloud-tab-project-pub-badge').textContent).toBe('1')
    })
    fireEvent.click(screen.getByTestId('cloud-tab-project-pub'))
    await waitFor(() => {
      expect(screen.getByTestId(`cloud-project-pub-approve-dispatch-${pub4Id}`).hasAttribute('disabled')).toBe(false)
    })
    view2.unmount()
  }, 30_000)

  it('retains pre/post-challenge expiry, concurrent reconciliation, expired filter, and approval_suspended recovery on authentic stack', async () => {
    const host = await startHostFixture()
    cleanups.push(() => host.close())

    let confirmOverride: ConfirmHandler | null = null
    const client = await mountAuthenticDesktopClient(host, {
      onConfirmOverride: () => confirmOverride,
    })
    cleanups.push(() => client.dispose())

    const sentCount = async () => countResultSchema.parse(await host.rpc({ op: 'sentCount' })).count

    // 1. Early expiry before challenge (`PUBLICATION_EXPIRED` + `expired` filter, 0 sends).
    const expiringId = pubIdResultSchema.parse(await host.rpc({
      op: 'createPending',
      clientRequestId: 'fs-pub-expire-1',
      summaryText: 'FS expiring publication citing guidelines.md.',
    })).publicationId

    const view1 = client.renderSettings()
    await waitFor(() => {
      expect(screen.getByTestId('cloud-tab-project-pub')).toBeTruthy()
    })
    fireEvent.click(screen.getByTestId('cloud-tab-project-pub'))
    await waitFor(() => {
      expect(screen.getByTestId(`cloud-project-pub-approve-dispatch-${expiringId}`).hasAttribute('disabled')).toBe(false)
    })

    await host.rpc({ op: 'advanceClock', deltaMs: 61_000 })
    fireEvent.click(screen.getByTestId(`cloud-project-pub-approve-dispatch-${expiringId}`))
    await waitFor(() => {
      expect(screen.getByTestId('cloud-project-pub-error').textContent).toContain('PUBLICATION_EXPIRED')
      expect(screen.getByTestId(`cloud-project-pub-card-${expiringId}`).textContent).toContain(en.cloudProjPubStateExpired)
      expect(screen.queryByTestId(`cloud-project-pub-approve-dispatch-${expiringId}`)).toBeNull()
    })
    fireEvent.change(screen.getByTestId('cloud-project-pub-filter'), { target: { value: 'expired' } })
    await waitFor(() => {
      expect(screen.getByTestId(`cloud-project-pub-card-${expiringId}`).textContent).toContain(en.cloudProjPubStateExpired)
    })
    expect(await sentCount()).toBe(0)

    // 2. Early concurrent reconciliation before challenge under 'uncertain' filter (`INVALID_STATE_TRANSITION`).
    const uncId = pubIdResultSchema.parse(await host.rpc({
      op: 'createUncertain',
      clientRequestId: 'fs-pub-unc-2',
      summaryText: 'FS uncertain publication citing guidelines.md.',
    })).publicationId

    fireEvent.change(screen.getByTestId('cloud-project-pub-filter'), { target: { value: 'uncertain' } })
    await waitFor(() => {
      expect(screen.queryByTestId(`cloud-project-pub-card-${expiringId}`)).toBeNull()
      expect(screen.getByTestId(`cloud-project-pub-reconcile-retry-${uncId}`).hasAttribute('disabled')).toBe(false)
    })

    const settledEarly = stateResultSchema.parse(await host.rpc({
      op: 'settleConcurrently',
      publicationId: uncId,
      reason: 'Settled concurrently by second manager',
    }))
    expect(settledEarly.state).toBe('suppressed')

    fireEvent.click(screen.getByTestId(`cloud-project-pub-reconcile-retry-${uncId}`))
    await waitFor(() => {
      expect(screen.getByTestId('cloud-project-pub-error').textContent).toContain('INVALID_STATE_TRANSITION')
      expect(screen.getByTestId('cloud-project-pub-empty')).toBeTruthy()
      expect(screen.queryByTestId(`cloud-project-pub-reconcile-retry-${uncId}`)).toBeNull()
    })

    fireEvent.change(screen.getByTestId('cloud-project-pub-filter'), { target: { value: '' } })
    await waitFor(() => {
      expect(screen.getByTestId(`cloud-project-pub-card-${uncId}`).textContent).toContain(en.cloudProjPubStateSuppressed)
      expect(screen.queryByTestId(`cloud-project-pub-reconcile-retry-${uncId}`)).toBeNull()
    })
    expect(await sentCount()).toBe(0)

    // 3. Post-challenge concurrent reconciliation control (`409 INVALID_STATE_TRANSITION` -> Suppressed, 0 sends).
    const uncPostId = pubIdResultSchema.parse(await host.rpc({
      op: 'createUncertain',
      clientRequestId: 'fs-pub-unc-post-3',
      summaryText: 'FS post-challenge uncertain publication citing guidelines.md.',
    })).publicationId
    fireEvent.click(screen.getByTestId('cloud-project-pub-refresh-btn'))
    await waitFor(() => {
      expect(screen.getByTestId(`cloud-project-pub-reconcile-retry-${uncPostId}`).hasAttribute('disabled')).toBe(false)
    })

    confirmOverride = async (parsed) => {
      await host.rpc({
        op: 'settleConcurrently',
        publicationId: uncPostId,
        reason: 'Settled concurrently after bob1 challenge issued',
      })
      return brokerPostResultSchema.parse(await host.rpc({
        op: 'brokerPost',
        endpointUrl: parsed.endpointUrl,
        path: parsed.path,
        body: parsed.body,
      }))
    }
    fireEvent.click(screen.getByTestId(`cloud-project-pub-reconcile-retry-${uncPostId}`))
    await waitFor(() => {
      expect(screen.getByTestId('cloud-project-pub-error').textContent).toContain('INVALID_STATE_TRANSITION')
      expect(screen.getByTestId(`cloud-project-pub-card-${uncPostId}`).textContent).toContain(en.cloudProjPubStateSuppressed)
      expect(screen.queryByTestId(`cloud-project-pub-reconcile-retry-${uncPostId}`)).toBeNull()
    })
    confirmOverride = null
    expect(await sentCount()).toBe(0)

    // 4. Post-challenge 403 AUDIENCE_UNRESOLVED -> approval_suspended -> filter -> recovery -> single approved send!
    const recoverId = pubIdResultSchema.parse(await host.rpc({
      op: 'createPending',
      clientRequestId: 'fs-pub-recover-4',
      summaryText: 'FS recoverable publication citing guidelines.md.',
    })).publicationId
    fireEvent.click(screen.getByTestId('cloud-project-pub-refresh-btn'))
    await waitFor(() => {
      expect(screen.getByTestId(`cloud-project-pub-approve-dispatch-${recoverId}`).hasAttribute('disabled')).toBe(false)
      expect(screen.getByTestId('cloud-tab-project-pub-badge').textContent).toBe('1')
    })

    await host.rpc({ op: 'setAudienceComplete', complete: false })
    fireEvent.click(screen.getByTestId(`cloud-project-pub-approve-dispatch-${recoverId}`))
    await waitFor(() => {
      expect(screen.getByTestId('cloud-project-pub-error').textContent).toContain('AUDIENCE_UNRESOLVED')
      expect(screen.getByTestId(`cloud-project-pub-card-${recoverId}`).textContent).toContain(
        en.cloudProjPubStateApprovalSuspended,
      )
      expect(screen.queryByTestId(`cloud-project-pub-dispatch-${recoverId}`)).toBeNull()
    })
    expect(await sentCount()).toBe(0)

    fireEvent.change(screen.getByTestId('cloud-project-pub-filter'), { target: { value: 'approval_suspended' } })
    await waitFor(() => {
      expect(screen.queryByTestId(`cloud-project-pub-card-${uncPostId}`)).toBeNull()
      expect(screen.getByTestId(`cloud-project-pub-card-${recoverId}`).textContent).toContain(
        en.cloudProjPubStateApprovalSuspended,
      )
      expect(screen.getByTestId(`cloud-project-pub-approve-dispatch-${recoverId}`).hasAttribute('disabled')).toBe(false)
      expect(screen.getByTestId('cloud-tab-project-pub-badge').textContent).toBe('1')
    })

    await host.rpc({ op: 'setAudienceComplete', complete: true })
    fireEvent.click(screen.getByTestId(`cloud-project-pub-approve-dispatch-${recoverId}`))
    await waitFor(() => {
      expect(screen.getByTestId('cloud-project-pub-notice').textContent).toContain(en.cloudProjPubStateSent)
      expect(screen.queryByTestId('cloud-project-pub-error')).toBeNull()
      expect(screen.queryByTestId('cloud-tab-project-pub-badge')).toBeNull()
    })
    expect(await sentCount()).toBe(1)
    view1.unmount()
  }, 30_000)
})
