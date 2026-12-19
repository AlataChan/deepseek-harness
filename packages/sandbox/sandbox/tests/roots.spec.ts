/**
 * Tests for the writable-root derivation: the mode's meaning as a canonical
 * allow-list. Pinned here so the fs fence and the Seatbelt profile — both
 * deriving from `writableRoots` — cannot drift.
 */

import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { canonicalPath, deniedWritableRoots, isSubpathOf, writableRoots } from '@deepseek-ai/dsh-sandbox'

/** Every temp root created by this file, removed after each test. */
const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('canonicalPath', () => {
  it('resolves symlinks (an existing path realpaths)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-roots-'))
    roots.push(dir)
    expect(canonicalPath(dir)).toBe(realpathSync.native(dir))
  })

  it('returns the spelling as-is when the path cannot be resolved (conservative — matches nothing until it exists)', () => {
    expect(canonicalPath('/does/not/exist/anywhere-xyz')).toBe('/does/not/exist/anywhere-xyz')
  })
})

describe('writableRoots', () => {
  it('read-only grants nothing', () => {
    expect(writableRoots({ mode: 'read-only', workspaceRoot: process.cwd() })).toEqual([])
  })

  it('workspace-write grants the workspace root plus the platform temp areas, canonical and deduplicated', () => {
    const ws = mkdtempSync(join(tmpdir(), 'dsh-ws-'))
    roots.push(ws)
    const writable = writableRoots({ mode: 'workspace-write', workspaceRoot: ws })
    expect(writable).toContain(realpathSync.native(ws))
    expect(writable).toContain(canonicalPath('/tmp'))
    expect(writable).toContain(realpathSync.native(tmpdir()))
    // Deduplicated after canonicalization (/tmp and os.tmpdir() may coincide).
    expect(new Set(writable).size).toBe(writable.length)
  })
})

describe('isSubpathOf and deniedWritableRoots', () => {
  it('checks canonical containment with boundary and case-sensitivity handling', () => {
    expect(isSubpathOf('/tmp/ws', '/tmp/ws', true)).toBe(true)
    expect(isSubpathOf('/tmp/ws/file.txt', '/tmp/ws', true)).toBe(true)
    expect(isSubpathOf('/tmp/ws-other/file.txt', '/tmp/ws', true)).toBe(false)
    expect(isSubpathOf('/tmp/ws', '/', true)).toBe(true)
    expect(isSubpathOf('/TMP/WS/file.txt', '/tmp/ws', false)).toBe(true)
    expect(isSubpathOf('/TMP/WS/file.txt', '/tmp/ws', true)).toBe(false)
  })

  it('returns empty deniedWritableRoots outside workspace-write or when unset/empty', () => {
    expect(deniedWritableRoots({ mode: 'read-only', workspaceRoot: '/tmp/a', deniedWritableRoots: ['/tmp/b'] })).toEqual([])
    expect(deniedWritableRoots({ mode: 'workspace-write', workspaceRoot: '/tmp/a' })).toEqual([])
    expect(deniedWritableRoots({ mode: 'workspace-write', workspaceRoot: '/tmp/a', deniedWritableRoots: [] })).toEqual([])
  })

  it('canonicalizes, deduplicates, and never self-denies the active workspaceRoot', () => {
    const wsA = mkdtempSync(join(tmpdir(), 'dsh-deny-a-'))
    const wsB = mkdtempSync(join(tmpdir(), 'dsh-deny-b-'))
    roots.push(wsA, wsB)
    const denied = deniedWritableRoots({
      mode: 'workspace-write',
      workspaceRoot: wsA,
      deniedWritableRoots: [wsA, wsB, wsB],
    })
    expect(denied).toEqual([realpathSync.native(wsB)])
  })
})
