// @vitest-environment jsdom
import type { ReactNode } from 'react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import CredentialsLocal from '@deepseek-ai/dsh-credentials-local'
import Storage from '@deepseek-ai/dsh-storage'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { TypertGatewayService } from '@deepseek-ai/dsh-api-gateway'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import * as uiRenderer from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { DesktopImLease } from '@deepseek-ai/dsh-experimental-im-feishu/desktop'
import DesktopIm from '../src/index.ts'
import { apply as applyClient, inject as clientInject } from '../src/client/index.ts'
import { zh } from '../src/client/locales.ts'

afterEach(cleanup)

async function mountDesktopImComposition(settingsDirectory: string) {
  const root = await mkdtemp(join(tmpdir(), 'desktop-im-composition-'))
  const host = new Context()
  const client = new Context()
  await mountAgentLoopTestDependencies(host)
  await host.plugin(JsonlSessionPersistence, { root: join(root, 'sessions'), compression: 'none' })
  await host.plugin(AgentLoop, { agents: [] })
  await host.plugin(Storage)
  await host.plugin(CredentialsLocal, { path: join(root, 'credentials.yaml'), watch: false })
  await host.plugin(TypertRegistry)
  await host.plugin(TypertGatewayService, {})
  const service = new DesktopIm(host, DesktopIm.Config({ settingsDirectory }))

  let interceptor: ((method: string, args: unknown) => Promise<unknown> | undefined) | undefined
  const rpcCall = vi.fn(async (_mount: string, method: string, payload: { args?: Record<string, unknown> }) => {
    if (interceptor !== undefined) {
      const overridden = await interceptor(method, payload.args ?? {})
      if (overridden !== undefined) return overridden
    }
    const [namespace, action] = method.split('/')
    if (namespace === 'llm' && action === 'listProviders') {
      return { ok: true as const, value: [] }
    }
    if (namespace === 'session' && action === 'modelCatalog') {
      return { ok: true as const, value: { groups: [] } }
    }
    try {
      const value = await host.typertGateway.invoke({
        namespace: namespace ?? '',
        method: action ?? '',
        args: payload.args ?? {},
      })
      return { ok: true as const, value }
    } catch (error) {
      const code = error instanceof RemoteError ? error.code : 'rpc/error'
      const message = error instanceof Error ? error.message : String(error)
      return { ok: false as const, error: { code, message, details: {} } }
    }
  })

  await client.plugin(uiRenderer)
  const slots = client.get('slots') as SlotRegistry
  const absentBinding = { key: undefined, hooks: {}, keyedHooks: {}, props: {} }
  const current = { getSnapshot: () => absentBinding, subscribe: () => () => {} }
  slots.installScope('session', { current, bindingSource: () => current } as never)
  const locale = new LocaleRuntime(client)
  locale.setLocale('zh')
  client.provide('locale', locale)
  slots.installLocale(locale)
  client.provide('uiWorkspace', { pickDirectory: vi.fn(async () => null) })
  client.provide('connection', { rpc: { call: rpcCall } })
  slots.register({
    name: 'root',
    children: {
      'settings.section': { kind: 'list', scope: 'root' },
      'shell.overlay': { kind: 'list', scope: 'root' },
    },
  } as never, ({ renderSlot }: { renderSlot: (name: string) => ReactNode }) => <>{renderSlot('settings.section')}</>)
  const plugin = client.plugin({ inject: clientInject, apply: applyClient })
  await plugin

  return {
    root,
    host,
    client,
    service,
    renderSettings: () => render(<>{slots.renderSlot('root', {})}</>),
    setInterceptor: (fn?: (method: string, args: unknown) => Promise<unknown> | undefined) => {
      interceptor = fn
    },
    dispose: async () => {
      cleanup()
      await plugin.dispose()
      await client.fiber.dispose()
      await host.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    },
  }
}

describe('desktop-im Client/Host bootstrap failure and recovery', () => {
  it('surfaces actionable ownership-busy copy when another process holds ownership.sqlite and recovers in-place on retry', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'desktop-im-busy-'))
    const settingsDir = join(dir, 'im')
    await mkdir(settingsDir, { recursive: true, mode: 0o700 })
    let externalLease: DesktopImLease | undefined = DesktopImLease.acquire(settingsDir)
    const composed = await mountDesktopImComposition(settingsDir)
    try {
      composed.renderSettings()
      const alert = await screen.findByRole('alert')
      expect(alert.textContent).toContain(zh.loadOwnershipBusy)
      expect(alert.textContent).not.toContain('ownership.sqlite')
      expect(alert.textContent).not.toContain(settingsDir)

      // Release the conflicting companion lease and retry in place without restarting the Host.
      externalLease.release()
      externalLease = undefined
      fireEvent.click(screen.getByRole('button', { name: zh.retry }))

      await waitFor(() => {
        expect(screen.getAllByRole('heading', { level: 3 }).map(node => node.textContent)).toEqual([zh.feishu, zh.dingtalk, zh.cloudSectionTitle])
      })
      expect(screen.queryByRole('alert')).toBeNull()
      expect(screen.getAllByText(zh.guidedTitle)).toHaveLength(2)
    } finally {
      externalLease?.release()
      await composed.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  }, 15_000)

  it('surfaces actionable bootstrap-failed copy on corrupt participant-room storage and recovers after repair', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'desktop-im-corrupt-'))
    const settingsDir = join(dir, 'im')
    await mkdir(settingsDir, { recursive: true, mode: 0o700 })
    const roomFile = join(settingsDir, 'participant-room.json')
    await writeFile(roomFile, '{not-valid-json', 'utf8')
    const composed = await mountDesktopImComposition(settingsDir)
    try {
      composed.renderSettings()
      const alert = await screen.findByRole('alert')
      expect(alert.textContent).toContain(zh.loadBootstrapFailed)
      expect(alert.textContent).not.toContain(roomFile)

      await rm(roomFile)
      fireEvent.click(screen.getByRole('button', { name: zh.retry }))

      await waitFor(() => {
        expect(screen.getAllByRole('heading', { level: 3 }).map(node => node.textContent)).toEqual([zh.feishu, zh.dingtalk, zh.cloudSectionTitle])
      })
      expect(screen.queryByRole('alert')).toBeNull()
    } finally {
      await composed.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  }, 15_000)

  it('distinguishes companion RPC timeouts from generic failures in the Client UI', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'desktop-im-timeout-'))
    const settingsDir = join(dir, 'im')
    const composed = await mountDesktopImComposition(settingsDir)
    try {
      let mode: 'timeout' | 'generic' | 'ok' = 'timeout'
      composed.setInterceptor(async (method) => {
        if (method !== 'desktopIm/list') return undefined
        if (mode === 'timeout') throw new Error('desktop API request desktopIm/list timed out')
        if (mode === 'generic') return { ok: false, error: { code: 'rpc/internal', message: 'boom', details: {} } }
        return undefined
      })

      composed.renderSettings()
      expect((await screen.findByRole('alert')).textContent).toContain(zh.loadTimeout)

      mode = 'generic'
      fireEvent.click(screen.getByRole('button', { name: zh.retry }))
      await waitFor(() => {
        expect(screen.getByRole('alert').textContent).toContain(zh.failed)
      })

      mode = 'ok'
      fireEvent.click(screen.getByRole('button', { name: zh.retry }))
      await waitFor(() => {
        expect(screen.getAllByRole('heading', { level: 3 }).map(node => node.textContent)).toEqual([zh.feishu, zh.dingtalk, zh.cloudSectionTitle])
      })
    } finally {
      await composed.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  }, 15_000)

  it('rejects remote calls after disposal and releases ownership.sqlite cleanly', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'desktop-im-dispose-'))
    const settingsDir = join(dir, 'im')
    const composed = await mountDesktopImComposition(settingsDir)
    try {
      await expect(composed.service.list()).resolves.toHaveLength(2)
      await composed.host.fiber.dispose()
      await expect(composed.service.list()).rejects.toMatchObject({ code: 'desktopIm/closed' })
      // Ownership lock must be released so a subsequent companion can immediately acquire it.
      const reacquired = DesktopImLease.acquire(settingsDir)
      reacquired.release()
    } finally {
      await composed.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  }, 15_000)
})
