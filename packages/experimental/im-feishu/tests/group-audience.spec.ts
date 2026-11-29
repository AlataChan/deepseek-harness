/** Group exposure fails closed until membership and grants are current. */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { assessGroupAudience, readAudienceFile } from '../src/group-audience.ts'

const now = Date.parse('2026-11-28T00:00:00.000Z')
const fresh = '2026-11-28T00:00:00.000Z'
const maxAgeMs = 60_000

function assess(snapshot: Parameters<typeof assessGroupAudience>[0], grants: readonly string[]) {
  return assessGroupAudience(snapshot, grants, now, maxAgeMs)
}

describe('group audience', () => {
  it('accepts a complete audience whose members all have grants', () => {
    expect(assess({
      complete: true, sourceReadable: true, observedAt: fresh, members: ['person-a', 'person-b'],
    }, ['person-a', 'person-b', 'person-c'])).toEqual({ ok: true })
  })

  it('fails closed when coverage, sources, a member grant, or freshness is unresolved', () => {
    expect(assess(undefined, ['person-a']).ok).toBe(false)
    expect(assess({ complete: false, sourceReadable: true, observedAt: fresh, members: ['person-a'] }, ['person-a']).ok).toBe(false)
    expect(assess({ complete: true, sourceReadable: false, observedAt: fresh, members: ['person-a'] }, ['person-a']).ok).toBe(false)
    expect(assess({ complete: true, sourceReadable: true, observedAt: fresh, members: [] }, ['person-a']).ok).toBe(false)
    expect(assess({ complete: true, sourceReadable: true, observedAt: fresh, members: ['person-a', 'person-b'] }, ['person-a']).ok).toBe(false)
    expect(assess({
      complete: true, sourceReadable: true, observedAt: '2026-11-27T00:00:00.000Z', members: ['person-a'],
    }, ['person-a'])).toEqual({ ok: false, reason: 'membership coverage is stale' })
  })

  it('treats a missing or invalid audience file as unresolved coverage', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-im-audience-'))
    expect(await readAudienceFile(join(root, 'missing.json'))).toBeUndefined()
    await writeFile(join(root, 'bad.json'), '{', 'utf8')
    expect(await readAudienceFile(join(root, 'bad.json'))).toBeUndefined()
    await writeFile(join(root, 'timeless.json'), JSON.stringify({
      complete: true, sourceReadable: true, members: ['person-a'],
    }), 'utf8')
    expect(await readAudienceFile(join(root, 'timeless.json'))).toBeUndefined()
    await writeFile(join(root, 'ok.json'), JSON.stringify({
      complete: true, sourceReadable: true, observedAt: fresh, members: ['person-a'],
    }), 'utf8')
    expect(await readAudienceFile(join(root, 'ok.json'))).toEqual({
      complete: true, sourceReadable: true, observedAt: fresh, members: ['person-a'],
    })
    await rm(root, { recursive: true, force: true })
  })
})
