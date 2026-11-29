/** The room port mints the connection and does not take a person. */
import { describe, expect, it } from 'vitest'
import { openParticipantRoom } from '../src/participant-room-gateway.ts'

describe('participant room gateway', () => {
  it('mints a connection id and reads only that id', async () => {
    const seen: unknown[][] = []
    const port = openParticipantRoom({
      beginPairing: (connectionId) => {
        seen.push(['begin', connectionId])
        return Promise.resolve({ code: 'pair-code', expiresAt: '2026-11-28T00:10:00.000Z' })
      },
      readRoom: (connectionId, taskId) => {
        seen.push(['read', connectionId, taskId ?? null])
        return Promise.resolve({ kind: 'unpaired' })
      },
    })
    const started = await port.begin()
    expect(started.code).toBe('pair-code')
    expect(started.connectionId).toMatch(/^[0-9a-f-]{36}$/)
    expect(await port.read(started.connectionId)).toEqual({ kind: 'unpaired' })
    expect(await port.read(started.connectionId, '6f1c3c2e-0c1a-4b2e-9d4a-6b7c8d9e0f1a')).toEqual({ kind: 'unpaired' })
    expect(seen).toEqual([
      ['begin', started.connectionId],
      ['read', started.connectionId, null],
      ['read', started.connectionId, '6f1c3c2e-0c1a-4b2e-9d4a-6b7c8d9e0f1a'],
    ])
    expect(JSON.stringify(seen)).not.toMatch(/person|operator|cookie|sessionId/)
  })
})
