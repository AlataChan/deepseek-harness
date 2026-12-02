/** Overlay importSample / importSpreadsheet write sqlite + manifest only. */

import { mkdtemp, readFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { AskDataConnectionRef, type AskDataSourceId } from '@deepseek-ai/dsh-host-ask-data'
import {
  getStoredSource, importSampleSource, importSpreadsheetSource, listAllSources,
  previewManagedSource, putStoredSource, withManifestLock,
} from '../src/sources.ts'
import { SAMPLE_DISPLAY_NAME } from '../src/limits.ts'
import * as sqliteWrite from '../src/sqlite-write.ts'

describe('overlay sources', () => {
  it('copies the packaged sample without opening a session', async () => {
    const home = await mkdtemp(join(tmpdir(), 'ask-data-sample-'))
    const ctx = new Context()
    const preview = await importSampleSource(home)
    expect(preview.source.kind).toBe('sample')
    expect(preview.source.displayName).toBe(SAMPLE_DISPLAY_NAME)
    expect(preview.source.connectionRef).toBeUndefined()
    expect(preview.tables[0]?.columns).toEqual(['日期', '渠道', '商品', '数量', '金额'])
    expect(preview.tables[0]?.rowCount).toBe(20)
    const listed = await listAllSources(ctx, home)
    expect(listed).toHaveLength(1)
    expect(listed[0]?.missing).toBe(false)
  })

  it('upgrades a legacy demo before preview without changing its id or reading imported rows', async () => {
    const home = await mkdtemp(join(tmpdir(), 'ask-data-demo-upgrade-'))
    const imported = await importSpreadsheetSource(home, 'fixture.csv', new TextEncoder().encode('列\n旧行\n'))
    const row = await getStoredSource(home, imported.source.id)
    await putStoredSource(home, { ...row, kind: 'sample' })
    const preview = await previewManagedSource(home, row.id)
    expect(preview?.source.id).toBe(row.id)
    expect(preview?.tables[0]?.sampleRows?.[0]).toContain('样品 A')
    expect((await getStoredSource(home, row.id)).sqlitePath).toBe('demo-sales-v2.sqlite')
    expect(await readFile(join(home, 'imports', row.id, 'source.csv'), 'utf8')).toBe('列\n旧行\n')
  })

  it('imports the sample CSV with zero warnings', async () => {
    const home = await mkdtemp(join(tmpdir(), 'ask-data-csv-'))
    const bytes = await readFile(new URL('../samples/sample-sales.csv', import.meta.url))
    const preview = await importSpreadsheetSource(home, 'dir/sample-sales.csv', bytes)
    expect(preview.warnings).toEqual([])
    expect(preview.source.kind).toBe('import')
    expect(preview.source.displayName).toBe('sample-sales.csv')
    expect(preview.source.connectionRef).toBeUndefined()
    expect(preview.tables[0]?.rowCount).toBe(20)
  })

  it('replaces an existing import and keeps connectionRef', async () => {
    const home = await mkdtemp(join(tmpdir(), 'ask-data-replace-'))
    const bytes = await readFile(new URL('../samples/sample-sales.csv', import.meta.url))
    const first = await importSpreadsheetSource(home, 'sales.csv', bytes)
    await putStoredSource(home, {
      ...await getStoredSource(home, first.source.id),
      connectionRef: AskDataConnectionRef('ask-data:kept'),
      lastUsedAt: '2026-01-01T00:00:00.000Z',
    })
    await importSpreadsheetSource(home, 'other.csv', bytes)
    const again = await importSpreadsheetSource(home, 'sales.csv', bytes, first.source.id)
    expect(again.source.id).toBe(first.source.id)
    expect(again.source.connectionRef).toBe('ask-data:kept')
    expect(again.source.lastUsedAt).toBe('2026-01-01T00:00:00.000Z')
  })

  it('replaces a same-named import instead of listing a twin', async () => {
    const home = await mkdtemp(join(tmpdir(), 'ask-data-twin-'))
    const bytes = await readFile(new URL('../samples/sample-sales.csv', import.meta.url))
    const first = await importSpreadsheetSource(home, 'dir/用户信息.csv', bytes)
    const second = await importSpreadsheetSource(home, 'elsewhere/用户信息.csv', bytes)
    expect(second.source.id).toBe(first.source.id)
    const listed = await listAllSources(new Context(), home)
    expect(listed).toHaveLength(1)
    expect(listed[0]?.displayName).toBe('用户信息.csv')
  })

  it('rejects replace of a missing source and abort during import', async () => {
    const home = await mkdtemp(join(tmpdir(), 'ask-data-miss-'))
    const bytes = await readFile(new URL('../samples/sample-sales.csv', import.meta.url))
    await expect(importSpreadsheetSource(
      home,
      'sales.csv',
      bytes,
      brandString<AskDataSourceId>('missing'),
    )).rejects.toMatchObject({ code: 'source-missing' })
    const ac = new AbortController()
    ac.abort()
    await expect(importSpreadsheetSource(home, 'sales.csv', bytes, undefined, ac.signal))
      .rejects.toThrow()
    await expect(getStoredSource(home, brandString<AskDataSourceId>('missing'))).rejects.toMatchObject({
      code: 'source-missing',
    })
  })

  it('replaces an existing sample and uses the known preview when sqlite3 is absent', async () => {
    const home = await mkdtemp(join(tmpdir(), 'ask-data-sample-again-'))
    const first = await importSampleSource(home)
    await putStoredSource(home, {
      ...await getStoredSource(home, first.source.id),
      connectionRef: AskDataConnectionRef('ask-data:sample'),
      lastUsedAt: '2026-02-01T00:00:00.000Z',
    })
    await importSpreadsheetSource(
      home,
      'other.csv',
      await readFile(new URL('../samples/sample-sales.csv', import.meta.url)),
    )
    const again = await importSampleSource(home)
    expect(again.source.id).toBe(first.source.id)
    expect(again.source.connectionRef).toBe('ask-data:sample')
    const find = vi.spyOn(sqliteWrite, 'findSqlite3').mockResolvedValue(undefined)
    const preview = await importSampleSource(home)
    expect(preview.tables[0]?.name).toBe('销售明细')
    find.mockRestore()
  })

  it('fails spreadsheet import when sqlite3 is missing', async () => {
    const home = await mkdtemp(join(tmpdir(), 'ask-data-no-sqlite-'))
    const find = vi.spyOn(sqliteWrite, 'findSqlite3').mockResolvedValue(undefined)
    const bytes = await readFile(new URL('../samples/sample-sales.csv', import.meta.url))
    await expect(importSpreadsheetSource(home, 'sales.csv', bytes)).rejects.toMatchObject({
      code: 'sqlite3-missing',
    })
    find.mockRestore()
  })

  it('lists unmatched saved connections next to managed rows', async () => {
    const home = await mkdtemp(join(tmpdir(), 'ask-data-saved-list-'))
    await importSampleSource(home)
    const ctx = new Context()
    ctx.provide('storageDomain', {
      get: () => ({
        table: (name: string) => name === 'profiles'
          ? {
            entries: () => [['extra', { database: '/b.sqlite', name: 'extra' }]][Symbol.iterator](),
            delete: async () => false,
          }
          : { entries: () => [][Symbol.iterator](), delete: async () => false },
      }),
    })
    const listed = await listAllSources(ctx, home)
    expect(listed.some(row => row.kind === 'saved')).toBe(true)
  })

  it('imports an xlsx and lists a managed row that already has a connectionRef', async () => {
    const home = await mkdtemp(join(tmpdir(), 'ask-data-xlsx-'))
    const bytes = await readFile(new URL('../samples/sample-sales.xlsx', import.meta.url))
    const preview = await importSpreadsheetSource(home, 'dir/sales.xlsx', bytes)
    expect(preview.source.displayName).toBe('sales.xlsx')
    await putStoredSource(home, {
      ...await getStoredSource(home, preview.source.id),
      connectionRef: AskDataConnectionRef('ask-data:xlsx'),
    })
    const listed = await listAllSources(new Context(), home)
    expect(listed[0]?.connectionRef).toBe('ask-data:xlsx')
    const other = await importSpreadsheetSource(
      home,
      'other.csv',
      await readFile(new URL('../samples/sample-sales.csv', import.meta.url)),
    )
    await putStoredSource(home, {
      ...await getStoredSource(home, other.source.id),
      displayName: 'other-renamed.csv',
    })
    expect((await getStoredSource(home, other.source.id)).displayName).toBe('other-renamed.csv')
    expect((await getStoredSource(home, preview.source.id)).connectionRef).toBe('ask-data:xlsx')
  })

  it('appends a stored row that is not already in the manifest', async () => {
    const home = await mkdtemp(join(tmpdir(), 'ask-data-put-'))
    await putStoredSource(home, {
      id: brandString<AskDataSourceId>('src-new'),
      displayName: 'new.csv',
      kind: 'import',
      sqlitePath: 'data.sqlite',
      sourceCopyPath: 'source.csv',
      warnings: [],
    })
    const listed = await listAllSources(new Context(), home)
    expect(listed).toHaveLength(1)
    expect(listed[0]?.id).toBe('src-new')
  })

  it('recovers the manifest lock after a failed writer', async () => {
    await expect(withManifestLock(async () => {
      throw new Error('writer failed')
    })).rejects.toThrow('writer failed')
    await expect(withManifestLock(async () => 'ok')).resolves.toBe('ok')
  })

  it('keeps listAllSources metadata-only without opening SQLite and previews one managed source on demand', async () => {
    const home = await mkdtemp(join(tmpdir(), 'ask-data-preview-'))
    const bytes = await readFile(new URL('../samples/sample-sales.csv', import.meta.url))
    const imported = await importSpreadsheetSource(home, 'donations.csv', bytes)

    const previewSpy = vi.spyOn(sqliteWrite, 'readSqlitePreviewReadOnly')
    const fullPreviewSpy = vi.spyOn(sqliteWrite, 'readSqlitePreview')
    const listed = await listAllSources(new Context(), home)
    expect(listed).toHaveLength(1)
    expect(listed[0]?.sourceFormat).toBe('csv')
    expect(listed[0]?.sizeBytes).toBe(bytes.byteLength)
    expect(typeof listed[0]?.updatedAt).toBe('string')
    expect(Object.hasOwn(listed[0]!, 'tables')).toBe(false)
    expect(previewSpy).not.toHaveBeenCalled()
    expect(fullPreviewSpy).not.toHaveBeenCalled()

    // On-demand preview reads schema and bounded real sample rows for one selected managed source.
    const preview = await previewManagedSource(home, imported.source.id)
    expect(preview).toBeDefined()
    expect(preview?.source.id).toBe(imported.source.id)
    expect(preview?.tables[0]?.columns).toEqual(['日期', '渠道', '商品', '数量', '金额'])
    expect(preview?.tables[0]?.rowCount).toBe(20)
    expect(preview?.tables[0]?.sampleRows?.length).toBeGreaterThan(0)
    expect(preview?.tables[0]?.sampleRows?.length).toBeLessThanOrEqual(3)

    // External saved connections never probe SQLite or external databases.
    previewSpy.mockClear()
    await expect(previewManagedSource(home, brandString<AskDataSourceId>('saved:warehouse')))
      .resolves.toBeUndefined()
    expect(previewSpy).not.toHaveBeenCalled()

    // Missing sqlite file returns undefined cleanly.
    await rm(join(home, 'imports', imported.source.id, 'data.sqlite'))
    await expect(previewManagedSource(home, imported.source.id)).resolves.toBeUndefined()

    // Path escapes outside the managed import directory are rejected.
    await putStoredSource(home, {
      id: brandString<AskDataSourceId>('src-escape'),
      displayName: 'escape.csv',
      kind: 'import',
      sqlitePath: '../../outside.sqlite',
      sourceCopyPath: 'source.csv',
      warnings: [],
    })
    await expect(previewManagedSource(home, brandString<AskDataSourceId>('src-escape')))
      .resolves.toBeUndefined()

    // A symlink inside one managed import pointing to another managed import's sqlite is rejected before reading rows.
    const victim = await importSpreadsheetSource(home, 'victim.csv', bytes)
    const attacker = await importSpreadsheetSource(home, 'attacker.csv', bytes)
    const attackerSqlite = join(home, 'imports', attacker.source.id, 'data.sqlite')
    const victimSqlite = join(home, 'imports', victim.source.id, 'data.sqlite')
    await rm(attackerSqlite)
    await symlink(victimSqlite, attackerSqlite)
    previewSpy.mockClear()
    await expect(previewManagedSource(home, attacker.source.id)).rejects.toMatchObject({
      code: 'source-invalid',
    })
    expect(previewSpy).not.toHaveBeenCalled()

    // Replacing the selected import directory itself with a symlink to a sibling import is also rejected.
    const dirRedirected = await importSpreadsheetSource(home, 'dir-redirect.csv', bytes)
    const redirectedDir = join(home, 'imports', dirRedirected.source.id)
    const victimDir = join(home, 'imports', victim.source.id)
    await rm(redirectedDir, { recursive: true, force: true })
    await symlink(victimDir, redirectedDir)
    previewSpy.mockClear()
    await expect(previewManagedSource(home, dirRedirected.source.id)).rejects.toMatchObject({
      code: 'source-invalid',
    })
    expect(previewSpy).not.toHaveBeenCalled()

    // A legitimate symlink strictly inside the same import directory remains readable.
    const internal = await importSpreadsheetSource(home, 'internal-link.csv', bytes)
    const internalDir = join(home, 'imports', internal.source.id)
    await symlink(join(internalDir, 'data.sqlite'), join(internalDir, 'alias.sqlite'))
    await putStoredSource(home, {
      ...await getStoredSource(home, internal.source.id),
      sqlitePath: 'alias.sqlite',
    })
    const aliasedPreview = await previewManagedSource(home, internal.source.id)
    expect(aliasedPreview?.tables[0]?.rowCount).toBe(20)

    previewSpy.mockRestore()
    fullPreviewSpy.mockRestore()
  })
})
