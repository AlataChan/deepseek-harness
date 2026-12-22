/**
 * Read-only history guards in ui-model-selection:
 * - /model command is unavailable and rejects direct options/onSelect calls on read-only sessions
 *   (whether readOnly arrives from cached listing or cold wire header snapshot)
 * - conversation.input.model seat reports available: false and performs no catalog/select RPC
 * - Ordinary sessions including those with omitted cwd remain selectable
 */
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import { createScope, type SessionListState, type SessionSnapshot } from '@deepseek-ai/dsh-api-session-controller/client'
import type { ModelSelection, ModelSelectionProjection } from '@deepseek-ai/dsh-api-session-controller/types'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import { sessionSnapshot as sessionFixture, TestRemote } from '@deepseek-ai/dsh-client-test-runtime'
import type { CommandContribution, PopupSelectSpec } from '@deepseek-ai/dsh-client-ui-commands/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { apply, inject } from '../src/client/index.ts'
import type { ModelSelectInjected } from '../src/client/slots.ts'

const sid = (id: string): SessionId => id as SessionId

const GROUPS = [{
  id: 'deepseek-official',
  name: 'DeepSeek',
  models: [{
    id: 'deepseek-v4-flash',
    name: 'DeepSeek-V4-Flash',
    description: 'Fast model',
  }],
}]

describe('ui-model-selection read-only history', () => {
  it('blocks /model command and composer model seat on read-only sessions while preserving ordinary omitted-cwd sessions', async () => {
    const ctx = new Context()
    const listStore = createSnapshotStore<SessionListState>({
      ids: [],
      byId: {},
      phase: 'ready',
      projectionsBySession: {},
    })
    const modelCatalog = vi.fn(async () => ({
      ok: true as const,
      value: { groups: GROUPS, defaultSelection: { provider: 'deepseek-official', model: 'deepseek-v4-flash' }, failures: [] },
    }))
    const selectModel = vi.fn(async () => ({ ok: true as const, value: { accepted: true as const } }))

    const scopes = new Map<SessionId, Context>()
    const bindings = new Map<SessionId, {
      session: {
        getSnapshot: () => SessionSnapshot
        projections: { faceOf: (name: string) => SnapshotStore<ModelSelectionProjection | undefined> }
      }
    }>()

    const addSession = (id: SessionId, options: { listReadOnly?: boolean; wireReadOnly?: boolean }) => {
      const scope = createScope(ctx, id)
      scopes.set(id, scope.ctx)
      const proj = createSnapshotStore<ModelSelectionProjection | undefined>(undefined)
      const snap: SessionSnapshot = {
        ...sessionFixture(id),
        ...(options.wireReadOnly ? { readOnly: true } : {}),
      }
      bindings.set(id, {
        session: {
          getSnapshot: () => snap,
          projections: { faceOf: () => proj },
        },
      })
      if (options.listReadOnly !== undefined) {
        const cur = listStore.getSnapshot()
        listStore.set({
          ...cur,
          ids: [...cur.ids, id],
          byId: {
            ...cur.byId,
            [id]: {
              id,
              ...(options.listReadOnly ? { readOnly: true, displayTitle: 'Training App' } : {}),
              running: false,
              blank: false,
              updatedAt: 1,
              retainedBy: { mainView: 1 },
            },
          },
        })
      }
    }

    let registeredCommand: CommandContribution | undefined
    let seatInject: ((sessionId: SessionId) => ModelSelectInjected) | undefined

    new TestRemote(ctx, { session: { modelCatalog, selectModel } })
    ctx.provide('locale', new LocaleRuntime(ctx))
    ctx.provide('sessions', {
      list: listStore,
      scope: (id: SessionId) => scopes.get(id),
      binding: (id: SessionId) => bindings.get(id),
      subagentAddress: () => undefined,
    } as never)
    ctx.provide('commandUi', {
      register: (contribution: CommandContribution) => {
        registeredCommand = contribution
        return () => { registeredCommand = undefined }
      },
    } as never)
    ctx.provide('slots', {
      inject: (_name: string, fn: () => () => void) => fn(),
      register: (def: { inject?: (sessionId: SessionId) => ModelSelectInjected }) => {
        seatInject = def.inject
        return () => { seatInject = undefined }
      },
    } as never)

    const fiber = ctx.plugin({ inject: [...inject], apply })
    await fiber.await()

    const roListed = sid('assist-ro-listed')
    const roColdWire = sid('assist-ro-cold-wire')
    const ordinaryNoCwd = sid('ordinary-no-cwd')
    addSession(roListed, { listReadOnly: true })
    addSession(roColdWire, { wireReadOnly: true })
    addSession(ordinaryNoCwd, { listReadOnly: false })

    expect(registeredCommand).toBeDefined()
    expect(seatInject).toBeDefined()
    const popup = registeredCommand!.ui as PopupSelectSpec

    // Both read-only forms are unavailable in /model command and reject direct calls.
    const signal = new AbortController().signal
    for (const roId of [roListed, roColdWire]) {
      expect(registeredCommand!.available?.({ sessionId: roId })).toBe(false)
      await expect(popup.options({ sessionId: roId }, signal)).rejects.toThrow(/read-only history/)
      await expect(popup.onSelect({ id: 'deepseek-official/deepseek-v4-flash', label: 'Flash' }, { sessionId: roId }))
        .rejects.toThrow(/read-only history/)

      const seat = seatInject!(roId)
      expect(seat.available).toBe(false)
      seat.load()
      const selection: ModelSelection = { provider: 'deepseek-official', model: 'deepseek-v4-flash' }
      await expect(seat.select(selection)).resolves.toBeUndefined()
    }
    expect(selectModel).not.toHaveBeenCalled()

    // Positive control: ordinary session with omitted cwd stays selectable.
    expect(registeredCommand!.available?.({ sessionId: ordinaryNoCwd })).toBe(true)
    const options = await popup.options({ sessionId: ordinaryNoCwd }, signal)
    expect(options.length).toBeGreaterThan(0)
    const ordinarySeat = seatInject!(ordinaryNoCwd)
    expect(ordinarySeat.available).toBe(true)
    const res = await ordinarySeat.select({ provider: 'deepseek-official', model: 'deepseek-v4-flash' })
    expect(res).toEqual({ ok: true, value: undefined })
    expect(selectModel).toHaveBeenCalledTimes(1)

    await fiber.dispose()
  })
})
