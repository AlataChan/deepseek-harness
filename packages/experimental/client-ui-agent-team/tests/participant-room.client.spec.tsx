// @vitest-environment jsdom

import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Context } from '@deepseek-ai/cordis'
import { ParticipantRoom, type ParticipantRoomSnapshot } from '../src/client/ParticipantRoom.tsx'
import { createParticipantRoomLoader } from '../src/client/participant-room-loader.ts'
import { zh, type TeamKey } from '../src/client/locales.ts'

afterEach(() => { cleanup() })

const t = (key: string): string => (key in zh ? zh[key as TeamKey] : key)

function ready(selectedId: string, title: string, resultText: string): ParticipantRoomSnapshot {
  return {
    kind: 'ready',
    tasks: [
      { taskId: 'task-a', title: '材料甲', projectCode: 'proj-a' },
      { taskId: 'task-b', title: '材料乙', projectCode: 'proj-a' },
    ],
    selectedId,
    title,
    projectCode: 'proj-a',
    snapshotVersion: 'snap-v3',
    state: 'completed',
    queue: 'done',
    sendStatus: 'sent',
    resultText,
    lead: { model: 'lead-model', sessionId: 'lead-session', status: 'inactive' },
    seats: [
      {
        name: 'archivist',
        model: 'seat-model',
        sessionId: 'seat-archivist',
        status: 'inactive',
        description: '资料员',
        result: { outcome: 'completed', summary: '索引核对完成' },
      },
      { name: 'drafter', model: 'seat-model', sessionId: null, status: 'unprovisioned' },
    ],
    boardTasks: [
      { id: 'bt-1', subject: '建立材料索引', status: 'completed', ownerName: 'archivist' },
    ],
    interactions: [
      { id: 'edge-1', from: 'lead', to: 'archivist', kind: 'message' },
    ],
  }
}

describe('participant room', () => {
  it('renders nothing when no participant room is configured on the desktop host', async () => {
    const loader = { read: () => Promise.resolve({ kind: 'unconfigured' as const }) }
    const { container } = render(<ParticipantRoom loader={loader} t={t} />)
    await waitFor(() => expect(container.innerHTML).toBe(''))
  })

  it('switches tasks, shows real board progress and seat results read-only, hides an unrelated task, and clears the view when access is revoked', async () => {
    const reads: (string | undefined)[] = []
    const answers = new Map<string, ParticipantRoomSnapshot>([
      ['task-a', ready('task-a', '材料甲', '甲完成')],
      ['task-b', ready('task-b', '材料乙', '乙完成')],
      ['task-other', { kind: 'denied' }],
    ])
    const loader = {
      read: (taskId?: string) => {
        reads.push(taskId)
        if (taskId === undefined) return Promise.resolve(ready('task-a', '材料甲', '甲完成'))
        return Promise.resolve(answers.get(taskId) ?? { kind: 'denied' as const })
      },
    }
    render(<ParticipantRoom loader={loader} t={t} />)
    expect((await screen.findByRole('button', { name: '材料甲' })).getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByText(/甲完成/)).toBeTruthy()
    expect(screen.getByText(/snap-v3/)).toBeTruthy()
    expect(screen.getByText(/索引核对完成/)).toBeTruthy()
    expect(screen.getByText(zh['participant.readonly'])).toBeTruthy()
    // Read-only room must not expose task creation or deletion controls.
    expect(screen.queryByRole('button', { name: zh.create })).toBeNull()
    expect(screen.queryByRole('button', { name: zh.delete })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '材料乙' }))
    await waitFor(() => expect(screen.getByText(/乙完成/)).toBeTruthy())
    expect(screen.queryByText(/甲完成/)).toBeNull()

    loader.read = () => Promise.resolve({ kind: 'denied' })
    fireEvent.click(screen.getByRole('button', { name: '材料乙' }))
    expect(await screen.findByText(zh['participant.denied'])).toBeTruthy()
    expect(screen.queryByText(/乙完成/)).toBeNull()

    loader.read = () => Promise.resolve({ kind: 'revoked' })
    fireEvent.click(screen.getByRole('button', { name: zh['participant.refresh'] }))
    expect(await screen.findByText(zh['participant.revoked'])).toBeTruthy()
    expect(screen.queryByText('材料甲')).toBeNull()
    expect(reads).toContain('task-b')
  })

  it('connects through DesktopIm RPC without sending person or operator identity and handles pairing and persistence', async () => {
    const calls: Array<{ method: string; args: Record<string, string> }> = []
    let paired = false
    const taskA = '6f1c3c2e-0c1a-4b2e-9d4a-6b7c8d9e0f1a'
    const taskB = '6f1c3c2e-0c1a-4b2e-9d4a-6b7c8d9e0f1b'
    let selected = taskA
    const ctx = new Context()
    ctx.provide('remote', {} as never)
    ctx.provide('connection', {
      rpc: {
        call: (_route: '/api', method: string, body: { args: Record<string, string> }) => {
          calls.push({ method, args: body.args })
          if (method === 'desktopIm/readParticipantRoom') {
            if (!paired) {
              return Promise.resolve({
                ok: true,
                value: { kind: 'pairing', connectionId: 'c1', code: 'CODE-42', expiresAt: '2026-11-28T01:00:00.000Z' },
              })
            }
            if (body.args.taskId !== undefined) selected = body.args.taskId
            return Promise.resolve({
              ok: true,
              value: {
                kind: 'ready',
                tasks: [
                  { taskId: taskA, title: '材料甲', projectCode: 'proj-a' },
                  { taskId: taskB, title: '材料乙', projectCode: 'proj-a' },
                ],
                view: {
                  taskId: selected,
                  title: selected === taskA ? '材料甲' : '材料乙',
                  projectCode: 'proj-a',
                  snapshotVersion: 'snap-v4',
                  state: 'completed',
                  queue: 'done',
                  sendStatus: 'sent',
                  resultText: selected === taskA ? '甲结果' : '乙结果',
                  lead: { model: 'lead-m', sessionId: 'lead-s', status: 'inactive' },
                  seats: [{ name: 'archivist', model: 'seat-m', sessionId: 's-1', status: 'inactive' }],
                  boardTasks: [{ id: 'b1', subject: '归档', status: 'completed', ownerName: 'archivist' }],
                  interactions: [],
                },
              },
            })
          }
          return Promise.resolve({ ok: false })
        },
      },
    } as never)

    const loader = createParticipantRoomLoader(ctx)
    render(<ParticipantRoom loader={loader} t={t} />)
    expect(await screen.findByText('im-op:room CODE-42')).toBeTruthy()

    // Confirm pairing on server and refresh.
    paired = true
    fireEvent.click(screen.getByRole('button', { name: zh['participant.refresh'] }))
    expect(await screen.findByText(/甲结果/)).toBeTruthy()

    // Switch to task B.
    fireEvent.click(screen.getByRole('button', { name: '材料乙' }))
    expect(await screen.findByText(/乙结果/)).toBeTruthy()

    // Simulate closing and reopening the UI with a brand-new loader (Host keeps selected = taskB).
    cleanup()
    const reopenedLoader = createParticipantRoomLoader(ctx)
    render(<ParticipantRoom loader={reopenedLoader} t={t} />)
    expect(await screen.findByText(/乙结果/)).toBeTruthy()

    // Verify no person, operator, cookie, or sessionId was ever sent over RPC.
    expect(JSON.stringify(calls)).not.toMatch(/person|operator|cookie|sessionId/)
    await ctx.fiber.dispose()
  })

  it('denies stale out-of-order task and pre-revocation responses and fails closed on read errors', async () => {
    const deferredA = Promise.withResolvers<ParticipantRoomSnapshot>()
    const deferredB = Promise.withResolvers<ParticipantRoomSnapshot>()
    const deferredPreRevoke = Promise.withResolvers<ParticipantRoomSnapshot>()
    const deferredRevoked = Promise.withResolvers<ParticipantRoomSnapshot>()
    let phase: 'initial' | 'switch' | 'revoke' | 'error' = 'initial'
    let refreshCount = 0
    const loader = {
      read: (taskId?: string): Promise<ParticipantRoomSnapshot> => {
        if (phase === 'initial') {
          phase = 'switch'
          return Promise.resolve(ready('task-a', '材料甲', '初始甲'))
        }
        if (phase === 'switch') {
          if (taskId === 'task-a') return deferredA.promise
          if (taskId === 'task-b') return deferredB.promise
        }
        if (phase === 'revoke') {
          refreshCount += 1
          return refreshCount === 1 ? deferredPreRevoke.promise : deferredRevoked.promise
        }
        return Promise.reject(new Error('network transport down'))
      },
    }
    render(<ParticipantRoom loader={loader} t={t} />)
    expect(await screen.findByText(/初始甲/)).toBeTruthy()

    // Trigger slow read for Task A followed immediately by fast read for Task B.
    fireEvent.click(screen.getByRole('button', { name: '材料甲' }))
    fireEvent.click(screen.getByRole('button', { name: '材料乙' }))
    deferredB.resolve(ready('task-b', '材料乙', '最新乙'))
    expect(await screen.findByText(/最新乙/)).toBeTruthy()
    deferredA.resolve(ready('task-a', '材料甲', '过期甲'))
    await Promise.resolve()
    await Promise.resolve()
    expect(screen.getByText(/最新乙/)).toBeTruthy()
    expect(screen.queryByText(/过期甲/)).toBeNull()

    // Slow pre-revocation ready response arriving after a newer revoked response must not leak task body.
    phase = 'revoke'
    fireEvent.click(screen.getByRole('button', { name: zh['participant.refresh'] }))
    fireEvent.click(screen.getByRole('button', { name: zh['participant.refresh'] }))
    deferredRevoked.resolve({ kind: 'revoked' })
    expect(await screen.findByText(zh['participant.revoked'])).toBeTruthy()
    deferredPreRevoke.resolve(ready('task-b', '材料乙', '撤销前残留'))
    await Promise.resolve()
    await Promise.resolve()
    expect(screen.getByText(zh['participant.revoked'])).toBeTruthy()
    expect(screen.queryByText(/撤销前残留/)).toBeNull()

    // Rejected read clears the view to denied.
    phase = 'error'
    fireEvent.click(screen.getByRole('button', { name: zh['participant.refresh'] }))
    expect(await screen.findByText(zh['participant.denied'])).toBeTruthy()
  })
})
