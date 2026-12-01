import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TeamError } from '../src/error.ts'
import {
  applySeatUpdate,
  InstitutionCatalog,
  INSTITUTION_SQUADS,
  projectInstitutionSquad,
  requireInstitutionSquad,
  resolveInstitutionCatalogPath,
  resolveTaskSeatBindings,
  standingLeadPrompt,
  standingSeatPrompt,
} from '../src/institution.ts'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('institution catalog file', () => {
  it('reads an empty catalog when the file is missing', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'dsh-inst-file-')), 'institution-squads.json')
    roots.push(path.slice(0, path.lastIndexOf('/')))
    const catalog = new InstitutionCatalog(path)
    await expect(catalog.read()).resolves.toEqual({ version: 1, leads: {}, seats: {} })
  })

  it('round-trips a seat update and separates catalog route from next/actual routes without mixing them', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'dsh-inst-file-')), 'institution-squads.json')
    roots.push(path.slice(0, path.lastIndexOf('/')))
    const catalog = new InstitutionCatalog(path)
    await catalog.update(file => applySeatUpdate(file, {
      squadId: 'comms',
      name: 'copywriter',
      provider: 'deepseek',
      model: 'catalog-model',
    }))
    const file = await catalog.read()
    const projected = projectInstitutionSquad(INSTITUTION_SQUADS[2]!, file, {
      nextRoutes: { copywriter: { provider: 'openrouter', model: 'live-model', source: 'subagent-descriptor' } },
      actualRoutes: { copywriter: { provider: 'openrouter', model: 'actual-model', source: 'request-header' } },
    })
    expect(projected.seats.find(seat => seat.name === 'copywriter')).toMatchObject({
      mode: 'fixed',
      provider: 'deepseek',
      model: 'catalog-model',
      catalogRoute: { provider: 'deepseek', model: 'catalog-model', source: 'catalog' },
      nextRoute: { provider: 'openrouter', model: 'live-model', source: 'subagent-descriptor' },
      lastActualRoute: { provider: 'openrouter', model: 'actual-model', source: 'request-header' },
    })
  })

  it('rejects invalid JSON and an unknown squad', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'dsh-inst-file-')), 'institution-squads.json')
    roots.push(path.slice(0, path.lastIndexOf('/')))
    writeFileSync(path, '{')
    const catalog = new InstitutionCatalog(path)
    await expect(catalog.read()).rejects.toSatisfy(
      (error: unknown) => error instanceof TeamError && error.code === 'TEAM_INSTITUTION_CATALOG',
    )
    expect(() => requireInstitutionSquad('sales')).toThrowError(TeamError)
    const prompt = standingSeatPrompt(INSTITUTION_SQUADS[0]!, INSTITUTION_SQUADS[0]!.seats[0]!)
    expect(prompt).toContain('archivist')
    expect(prompt).toContain('资料员')
    expect(prompt).toContain('回复和思考过程一律用中文')
    expect(prompt).toContain('不要向用户追问本工种的文件路径')
    const leadPrompt = standingLeadPrompt(INSTITUTION_SQUADS[1]!)
    expect(leadPrompt).toContain('案例组')
    expect(leadPrompt).toContain('notetaker→redactor→case-writer→librarian')
    expect(leadPrompt).toContain('不要向用户追问每个工种的文件路径')
  })

  it('clears a seat route, rejects incomplete overrides, and rejects a wrong catalog version', async () => {
    expect(() => applySeatUpdate({ version: 1, leads: {}, seats: {} }, {
      squadId: 'comms',
      name: 'copywriter',
      model: 'x',
    })).toThrowError(TeamError)
    const filled = applySeatUpdate({ version: 1, leads: {}, seats: {} }, {
      squadId: 'comms',
      name: 'copywriter',
      provider: 'p',
      model: 'x',
    })
    expect(filled.seats.comms?.copywriter).toEqual({ mode: 'fixed', provider: 'p', model: 'x' })
    expect(applySeatUpdate(filled, { squadId: 'comms', name: 'copywriter' }).seats.comms?.copywriter).toBeUndefined()
    const following = applySeatUpdate(filled, {
      squadId: 'comms',
      name: 'copywriter',
      mode: 'follow_coordinator',
    })
    expect(following.seats.comms?.copywriter).toEqual({ mode: 'follow_coordinator' })
    const path = join(mkdtempSync(join(tmpdir(), 'dsh-inst-file-')), 'institution-squads.json')
    roots.push(path.slice(0, path.lastIndexOf('/')))
    writeFileSync(path, '{"version":2}\n')
    await expect(new InstitutionCatalog(path).read()).rejects.toSatisfy(
      (error: unknown) => error instanceof TeamError && error.code === 'TEAM_INSTITUTION_CATALOG',
    )
  })

  it('uses DSH_HOME when the configured path is blank', () => {
    expect(resolveInstitutionCatalogPath()).toContain('institution-squads.json')
    expect(resolveInstitutionCatalogPath('')).toContain('institution-squads.json')
    expect(resolveInstitutionCatalogPath('/tmp/custom.json')).toBe('/tmp/custom.json')
  })

  it('rethrows a non-missing catalog read and keeps writing after a failed update', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-inst-file-'))
    roots.push(dir)
    const asDir = join(dir, 'not-a-file')
    mkdirSync(asDir)
    await expect(new InstitutionCatalog(asDir).read()).rejects.toBeDefined()
    const path = join(dir, 'institution-squads.json')
    const catalog = new InstitutionCatalog(path)
    await expect(catalog.update(() => {
      throw new Error('edit failed')
    })).rejects.toThrow('edit failed')
    await catalog.update(file => applySeatUpdate(file, {
      squadId: 'document',
      name: 'reviewer',
      provider: 'only-provider',
      model: 'only-model',
    }))
    expect((await catalog.read()).seats.document?.reviewer).toEqual({
      mode: 'fixed',
      provider: 'only-provider',
      model: 'only-model',
    })
  })

  it('preserves v1 catalogs without taskSeats and round-trips frozen per-task seat bindings', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'dsh-inst-file-')), 'institution-squads.json')
    roots.push(path.slice(0, path.lastIndexOf('/')))
    writeFileSync(path, JSON.stringify({
      version: 1,
      taskSquads: { 'legacy-task': 'document' },
      leads: {},
      seats: { document: { drafter: { provider: 'p-old', model: 'm-old' } } },
    }))
    const catalog = new InstitutionCatalog(path)
    const legacy = await catalog.read()
    expect(legacy.version).toBe(1)
    expect(legacy.taskSquads).toEqual({ 'legacy-task': 'document' })
    expect(legacy.taskSeats).toBeUndefined()

    const frozen = resolveTaskSeatBindings(INSTITUTION_SQUADS[0]!, {
      drafter: { provider: 'p-old', model: 'm-old' },
      reviewer: { mode: 'fixed', provider: 'p-fixed', model: 'm-fixed', reasoningEffort: 'high' },
      archivist: { mode: 'follow_coordinator' },
    })
    expect(frozen).toEqual({
      archivist: { mode: 'follow_coordinator' },
      drafter: { mode: 'fixed', provider: 'p-old', model: 'm-old' },
      'metric-checker': { mode: 'follow_coordinator' },
      reviewer: { mode: 'fixed', provider: 'p-fixed', model: 'm-fixed', reasoningEffort: 'high' },
    })

    await catalog.update(file => ({
      ...file,
      taskSquads: { ...file.taskSquads, 'new-task': 'document' },
      taskSeats: { ...file.taskSeats, 'new-task': frozen },
    }))
    const reloaded = await new InstitutionCatalog(path).read()
    expect(reloaded.version).toBe(1)
    expect(reloaded.taskSeats?.['new-task']).toEqual(frozen)
    expect(reloaded.taskSeats?.['legacy-task']).toBeUndefined()
  })

  it('names a non-Error JSON parse failure', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'dsh-inst-file-')), 'institution-squads.json')
    roots.push(path.slice(0, path.lastIndexOf('/')))
    writeFileSync(path, '{"version":1}\n')
    const original = JSON.parse
    JSON.parse = (() => {
      throw 'boom'
    }) as typeof JSON.parse
    try {
      await expect(new InstitutionCatalog(path).read()).rejects.toSatisfy(
        (error: unknown) => error instanceof TeamError
          && error.code === 'TEAM_INSTITUTION_CATALOG'
          && error.message.includes('parse failed'),
      )
    } finally {
      JSON.parse = original
    }
  })
})
