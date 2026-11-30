// @vitest-environment jsdom
/** Five-layer (+ Execution Host) diagnostic summary model, redaction, and bilingual rendering tests. */

import { cleanup, fireEvent, render, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MutableSessionEventSource } from '@deepseek-ai/dsh-api-session-controller/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { bindSnapshotSelector, makeTranslate, sessionSnapshot } from '@deepseek-ai/dsh-client-test-runtime'
import { SessionSeq, type SessionId } from '@deepseek-ai/dsh-session/types'
import { en, zh } from '../src/client/locales.ts'
import { SessionInspectorView, type SessionInspectorProps } from '../src/client/views/View.tsx'
import {
  classifyEventLayer,
  HarnessLayersModel,
  summarizeHarnessLayers,
} from '../src/client/views/harness-layers/model.ts'
import { HarnessLayersView } from '../src/client/views/harness-layers/HarnessLayersView.tsx'
import type { InspectorRow } from '../src/client/views/table-model.ts'

afterEach(cleanup)

describe('HarnessLayersModel and summarizeHarnessLayers', () => {
  it('classifies events across Prompt, Context, Harness, Loop, Graph, and outer Execution Host with redaction', () => {
    expect(classifyEventLayer('user/message')).toBe('prompt')
    expect(classifyEventLayer('system-prompt/rendered')).toBe('prompt')
    expect(classifyEventLayer('context/snapshot')).toBe('context')
    expect(classifyEventLayer('compaction/applied')).toBe('context')
    expect(classifyEventLayer('tool/call')).toBe('harness')
    expect(classifyEventLayer('approval/requested')).toBe('harness')
    expect(classifyEventLayer('turn/start')).toBe('loop')
    expect(classifyEventLayer('step/start')).toBe('loop')
    expect(classifyEventLayer('workflow/step')).toBe('graph')
    expect(classifyEventLayer('schedule/change')).toBe('graph')
    expect(classifyEventLayer('session/opened')).toBe('host')

    const source = new MutableSessionEventSource()
    source.replace([
      { type: 'event', event: { type: 'session/opened', seq: SessionSeq(1), time: 1, data: {} } as never },
      { type: 'event', event: { type: 'user/message', seq: SessionSeq(2), time: 2, data: { source: { kind: 'schedule' } } } as never },
      { type: 'event', event: { type: 'context/snapshot', seq: SessionSeq(3), time: 3, data: {} } as never },
      { type: 'event', event: { type: 'turn/start', seq: SessionSeq(4), time: 4, data: { turn: 1 } } as never },
      { type: 'event', event: { type: 'step/start', seq: SessionSeq(5), time: 5, data: { turn: 1, step: 1 } } as never },
      { type: 'event', event: { type: 'approval/requested', seq: SessionSeq(6), time: 6, data: { turn: 1, step: 1 } } as never },
      { type: 'event', event: { type: 'tool/call', seq: SessionSeq(7), time: 7, data: { name: 'read', token: 'sk-secret-123456789' } } as never },
      { type: 'event', event: { type: 'tool/call', seq: SessionSeq(8), time: 8, data: { name: 'sk-leak-987654321' } } as never },
      { type: 'event', event: { type: 'tool/result', seq: SessionSeq(9), time: 9, data: { name: 'read' } } as never },
      { type: 'event', event: { type: 'schedule/change', seq: SessionSeq(10), time: 10, data: {} } as never },
      { type: 'event', event: { type: 'turn/end', seq: SessionSeq(11), time: 11, data: { turn: 1 } } as never },
    ], true)

    const summary = summarizeHarnessLayers(source.getSnapshot())
    expect(summary.totalEvents).toBe(11)
    expect(summary.hasOlder).toBe(true)
    expect(summary.turnCount).toBe(1)
    expect(summary.stepCount).toBe(1)
    expect(summary.toolCallCount).toBe(2)
    expect(summary.approvalCount).toBe(1)
    expect(summary.activeStage).toBe('answer')

    const byLayer = Object.fromEntries(summary.layers.map(layer => [layer.id, layer]))
    expect(byLayer.prompt?.count).toBe(1)
    expect(byLayer.prompt?.recentSignals).toEqual(['user/message [schedule]'])
    expect(byLayer.context?.count).toBe(1)
    expect(byLayer.harness?.count).toBe(4)
    expect(byLayer.harness?.recentSignals.join(' ')).not.toContain('sk-secret-123456789')
    expect(byLayer.harness?.recentSignals.join(' ')).not.toContain('sk-leak-987654321')
    expect(byLayer.harness?.recentSignals).toContain('tool/call ([redacted])')
    expect(byLayer.loop?.count).toBe(3)
    expect(byLayer.graph?.count).toBe(1)
    expect(summary.host.count).toBe(1)
    expect(summary.host.recentSignals).toEqual(['session/opened'])

    // Lazy observable model updates only while subscribed.
    const model = new HarnessLayersModel(source)
    const listener = vi.fn()
    const unsubscribe = model.subscribe(listener)
    source.replace([
      ...source.getSnapshot().entries,
      { type: 'event', event: { type: 'workflow/step', seq: SessionSeq(12), time: 12, data: {} } as never },
    ], false)
    expect(listener).toHaveBeenCalled()
    expect(model.getSnapshot().totalEvents).toBe(12)
    expect(model.getSnapshot().layers.find(l => l.id === 'graph')?.count).toBe(2)
    unsubscribe()
  })

  it('renders localized Chinese and English five-layer summaries and switches cleanly from SessionInspectorView', async () => {
    const source = new MutableSessionEventSource()
    source.replace([
      { type: 'event', event: { type: 'user/message', seq: SessionSeq(1), time: 1, data: { source: { kind: 'user' } } } as never },
      { type: 'event', event: { type: 'turn/start', seq: SessionSeq(2), time: 2, data: { turn: 1 } } as never },
      { type: 'event', event: { type: 'tool/call', seq: SessionSeq(3), time: 3, data: { name: 'read' } } as never },
    ], true)
    const model = new HarnessLayersModel(source)
    const loadOlder = vi.fn(async () => {})

    const zhUi = render(
      <HarnessLayersView
        useLayersSummary={bindSnapshotSelector(model)}
        loadOlder={loadOlder}
        t={makeTranslate(zh)}
      />,
    )
    expect(zhUi.getByText(zh['layers.host.title'])).toBeTruthy()
    expect(zhUi.getByText(zh['layers.layer.prompt.title'])).toBeTruthy()
    expect(zhUi.getByText(zh['layers.layer.context.title'])).toBeTruthy()
    expect(zhUi.getByText(zh['layers.layer.harness.title'])).toBeTruthy()
    expect(zhUi.getByText(zh['layers.layer.loop.title'])).toBeTruthy()
    expect(zhUi.getByText(zh['layers.layer.graph.title'])).toBeTruthy()
    expect(zhUi.getByText(zh['layers.stage.runTool'])).toBeTruthy()
    fireEvent.click(zhUi.getByRole('button', { name: zh['table.older'] }))
    expect(loadOlder).toHaveBeenCalledOnce()
    zhUi.unmount()

    const rows = createSnapshotStore<readonly InspectorRow[]>([])
    const props: SessionInspectorProps = {
      useChatRows: bindSnapshotSelector(rows),
      useLogRows: bindSnapshotSelector(rows),
      useLayersSummary: bindSnapshotSelector(model),
      useChatRecord: () => undefined,
      useLogRecord: () => undefined,
      useSession: bindSnapshotSelector(createSnapshotStore(sessionSnapshot('layers-session' as SessionId))),
      objects: {
        sessionId: 'layers-session' as SessionId,
        updates: createSnapshotStore<object>({}),
        reference: () => undefined,
        row: () => undefined,
      },
      pickRow: () => undefined,
      recordType: () => undefined,
      logChatTarget: () => undefined,
      chatRoot: () => undefined,
      resolveChatTargets: () => [],
      pickChat: () => undefined,
      loadOlder: async () => {},
      t: makeTranslate(en),
    }

    const ui = render(<SessionInspectorView {...props} />)
    fireEvent.change(ui.getByRole('combobox', { name: en['view.presentation'] }), {
      target: { value: 'harness-layers' },
    })
    const hostRegion = ui.getByRole('region', { name: en['layers.host.title'] })
    expect(within(hostRegion).getByText(en['layers.layer.prompt.title'])).toBeTruthy()
    expect(within(hostRegion).getByText(en['layers.layer.graph.title'])).toBeTruthy()
    expect(ui.queryByRole('button', { name: en['picker.pick'] })).toBeNull()
  })
})
