// @vitest-environment jsdom
/**
 * Full-stack Desktop Phase B inbox regression mounting real `CloudProjectPublicationInboxSection`
 * against a spawned Host fixture running real `CloudPublishStore`, real loopback TLS 1.3
 * `ResidentAdminTlsServer`, and real SQLite-backed `CloudProjectPublicationService`.
 *
 * Covers early (pre-challenge `prepareBroker`) and post-challenge server state divergence:
 * - Pending approval expires before challenge issuance (`PUBLICATION_EXPIRED`, 0 sends, UI updates
 *   to Expired and matches the `expired` filter).
 * - Uncertain delivery settled concurrently by a second manager before challenge issuance
 *   (`INVALID_STATE_TRANSITION`, filtered `uncertain` view empties, All view shows `Suppressed`).
 * - Post-challenge concurrent settlement (`409 INVALID_STATE_TRANSITION`) and `403 AUDIENCE_UNRESOLVED`
 *   -> `approval_suspended` -> filter -> recovery -> single approved send.
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { request as httpRequest } from 'node:http'
import { resolve } from 'node:path'
import { z } from 'zod'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CloudProjectPublicationInboxSection,
  type CloudProjectPublicationInboxActions,
} from '../src/client/CloudProjectPublicationInboxSection.tsx'
import { en, type ImLocaleKey } from '../src/client/locales.ts'
import type { NativeAdminBrokerClient } from '../src/client/native-broker.ts'
import type {
  CloudOrgConnectionSummary,
  CloudProjectPublicationBrokerContext,
  CloudProjectPublicationRecordClient,
} from '../src/cloud-publish-schema.ts'

const HOST_FIXTURE = resolve(import.meta.dirname, 'fixtures/phase-b-inbox-fullstack-host.ts')

const readyBannerSchema = z.object({
  ready: z.literal(true),
  port: z.number().int().positive(),
  orgStatus: z.custom<CloudOrgConnectionSummary>(value => typeof value === 'object' && value !== null),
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

const pubIdResultSchema = z.object({ publicationId: z.string() })
const stateResultSchema = z.object({ state: z.string() })
const countResultSchema = z.object({ count: z.number().int() })
const brokerPostResultSchema = z.object({ statusCode: z.number().int(), body: z.unknown() })
const recordListSchema = z.custom<readonly CloudProjectPublicationRecordClient[]>(value => Array.isArray(value))
const recordSchema = z.custom<CloudProjectPublicationRecordClient>(value => typeof value === 'object' && value !== null)
const dispatchResultSchema = z.object({ record: recordSchema })
const brokerCtxSchema = z.custom<CloudProjectPublicationBrokerContext>(value => typeof value === 'object' && value !== null)

interface RunningHostFixture {
  readonly orgStatus: CloudOrgConnectionSummary
  rpc(payload: Record<string, unknown>): Promise<unknown>
  close(): Promise<void>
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
    orgStatus: banner.orgStatus,
    rpc: payload => postLocalRpc(banner.port, payload),
    close: async () => {
      await postLocalRpc(banner.port, { op: 'shutdown' }).catch(() => undefined)
      await stopChildProcess(child)
    },
  }
}

function makeLiveBroker(host: RunningHostFixture): NativeAdminBrokerClient {
  const unsupported = (): Promise<never> => Promise.reject(new Error('unexpected broker call'))
  return {
    cloudModel: unsupported,
    cloudWebSearch: unsupported,
    cloudFeishu: unsupported,
    cloudDingTalk: unsupported,
    savedLinuxStatus: unsupported,
    reconnectSavedLinux: unsupported,
    updateSavedLinuxKey: unsupported,
    installSavedLinux: unsupported,
    resumeSavedLinux: unsupported,
    disconnectSavedLinux: unsupported,
    pickBootstrapIdentity: unsupported,
    discoverLinux: unsupported,
    installLinux: unsupported,
    enrollLinux: unsupported,
    isolationStatus: unsupported,
    sessionStatus: unsupported,
    clearSession: unsupported,
    probeSshHostKey: unsupported,
    trustSshHostKey: unsupported,
    sshVerifyChallenge: unsupported,
    exchangeAdminSession: unsupported,
    privilegedRequest: unsupported,
    adminApiRequest: unsupported,
    sshInstall: unsupported,
    confirmProjectPublication: async args => brokerPostResultSchema.parse(await host.rpc({
      op: 'brokerPost',
      endpointUrl: args.endpointUrl,
      path: args.path,
      body: args.body,
    })),
  }
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  cleanup()
  while (cleanups.length > 0) {
    await cleanups.pop()?.().catch(() => undefined)
  }
})

describe('Desktop Phase B full-stack inbox recovery (React + CloudPublishStore + ResidentAdminTlsServer)', () => {
  it('reloads current state and buttons on early expiry, pre/post-challenge reconciliation, and approval_suspended recovery', async () => {
    const host = await startHostFixture()
    cleanups.push(() => host.close())

    const actions: CloudProjectPublicationInboxActions = {
      listPublications: async filter => recordListSchema.parse(await host.rpc({
        op: 'listPublications',
        ...(filter !== undefined ? { filter } : {}),
      })),
      getPublication: async publicationId => recordSchema.parse(await host.rpc({ op: 'getPublication', publicationId })),
      dispatchPublication: async publicationId => dispatchResultSchema.parse(await host.rpc({
        op: 'dispatchPublication',
        publicationId,
      })),
      prepareBroker: async input => brokerCtxSchema.parse(await host.rpc({ op: 'prepareBroker', input })),
    }
    const tEn = (key: ImLocaleKey) => en[key]
    const sentCount = async () => countResultSchema.parse(await host.rpc({ op: 'sentCount' })).count

    // 1. Early timing (approval expiry before challenge): open pending card, advance clock +61s, click Approve ->
    //    real prepareBroker hits real /challenge -> 409 PUBLICATION_EXPIRED -> inbox refreshes to Expired, 0 sends,
    //    and selecting the `expired` filter hits real `/v1/org/project-publications/list` with `{ status: 'expired' }`!
    const expiringId = pubIdResultSchema.parse(await host.rpc({
      op: 'createPending',
      clientRequestId: 'fs-pub-expire-1',
      summaryText: 'FS expiring publication citing guidelines.md.',
    })).publicationId

    const view1 = render(
      <CloudProjectPublicationInboxSection
        orgStatus={host.orgStatus}
        isolation={{ isolated: true, platform: 'macos', mechanism: 'keychain' }}
        broker={makeLiveBroker(host)}
        actions={actions}
        t={tEn}
      />,
    )
    await waitFor(() => {
      expect(screen.getByTestId(`cloud-project-pub-approve-dispatch-${expiringId}`)).toBeTruthy()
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
    view1.unmount()

    // 2. Early timing (concurrent reconciliation before challenge): create uncertain publication, filter inbox to
    //    'uncertain', second manager device settles confirmed_not_sent_cancel -> bob1 clicks retry ->
    //    real /challenge rejects INVALID_STATE_TRANSITION -> filtered view empties, All view shows Suppressed!
    const uncId = pubIdResultSchema.parse(await host.rpc({
      op: 'createUncertain',
      clientRequestId: 'fs-pub-unc-2',
      summaryText: 'FS uncertain publication citing guidelines.md.',
    })).publicationId

    const view2 = render(
      <CloudProjectPublicationInboxSection
        orgStatus={host.orgStatus}
        isolation={{ isolated: true, platform: 'macos', mechanism: 'keychain' }}
        broker={makeLiveBroker(host)}
        actions={actions}
        t={tEn}
      />,
    )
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
    view2.unmount()

    // 3. Post-challenge concurrent reconciliation control: second manager settles AFTER bob1 obtains challenge ->
    //    real /reconcile returns 409 INVALID_STATE_TRANSITION -> UI refreshes card to Suppressed, 0 sends!
    const uncPostId = pubIdResultSchema.parse(await host.rpc({
      op: 'createUncertain',
      clientRequestId: 'fs-pub-unc-post-3',
      summaryText: 'FS post-challenge uncertain publication citing guidelines.md.',
    })).publicationId

    const baseBroker = makeLiveBroker(host)
    let settleBeforeConfirm = false
    const raceBroker: NativeAdminBrokerClient = {
      ...baseBroker,
      confirmProjectPublication: async (args) => {
        if (settleBeforeConfirm) {
          settleBeforeConfirm = false
          await host.rpc({
            op: 'settleConcurrently',
            publicationId: uncPostId,
            reason: 'Settled concurrently after bob1 challenge issued',
          })
        }
        return baseBroker.confirmProjectPublication(args)
      },
    }

    const view3 = render(
      <CloudProjectPublicationInboxSection
        orgStatus={host.orgStatus}
        isolation={{ isolated: true, platform: 'macos', mechanism: 'keychain' }}
        broker={raceBroker}
        actions={actions}
        t={tEn}
      />,
    )
    await waitFor(() => {
      expect(screen.getByTestId(`cloud-project-pub-reconcile-retry-${uncPostId}`).hasAttribute('disabled')).toBe(false)
    })
    settleBeforeConfirm = true
    fireEvent.click(screen.getByTestId(`cloud-project-pub-reconcile-retry-${uncPostId}`))
    await waitFor(() => {
      expect(screen.getByTestId('cloud-project-pub-error').textContent).toContain('INVALID_STATE_TRANSITION')
      expect(screen.getByTestId(`cloud-project-pub-card-${uncPostId}`).textContent).toContain(en.cloudProjPubStateSuppressed)
      expect(screen.queryByTestId(`cloud-project-pub-reconcile-retry-${uncPostId}`)).toBeNull()
    })
    expect(await sentCount()).toBe(0)

    // 4. Post-challenge approval suspension + filter + recovery control: failed approval (403 AUDIENCE_UNRESOLVED) ->
    //    card refreshes to approval_suspended -> filter 'approval_suspended' works via real status mapping ->
    //    audience recovers -> Approve & send dispatches once cleanly!
    const recoverId = pubIdResultSchema.parse(await host.rpc({
      op: 'createPending',
      clientRequestId: 'fs-pub-recover-4',
      summaryText: 'FS recoverable publication citing guidelines.md.',
    })).publicationId
    fireEvent.click(screen.getByTestId('cloud-project-pub-refresh-btn'))
    await waitFor(() => {
      expect(screen.getByTestId(`cloud-project-pub-approve-dispatch-${recoverId}`).hasAttribute('disabled')).toBe(false)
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
    })

    await host.rpc({ op: 'setAudienceComplete', complete: true })
    fireEvent.click(screen.getByTestId(`cloud-project-pub-approve-dispatch-${recoverId}`))
    await waitFor(() => {
      expect(screen.getByTestId('cloud-project-pub-notice').textContent).toContain(en.cloudProjPubStateSent)
      expect(screen.queryByTestId('cloud-project-pub-error')).toBeNull()
    })
    expect(await sentCount()).toBe(1)
    view3.unmount()
  }, 30_000)
})
