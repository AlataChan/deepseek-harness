/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { DataSourcePage } from '../src/client/DataSourcePage.tsx'
import { AskDataChip } from '../src/client/AskDataChip.tsx'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { zh } from '../src/client/locales.ts'
import { sourceHueIndex, sourceInitial } from '../src/client/source-initial.ts'
import { ASK_DATA_RULE_IDS } from '../src/limits.ts'
import { encodeAskDataBytes, readFileBytes } from '../src/client/bytes.ts'
import { PreviewPanel } from '../src/client/PreviewPanel.tsx'

const t = (key: keyof typeof zh): string => zh[key]

function expectNoRuleIds(text: string): void {
  for (const id of ASK_DATA_RULE_IDS) expect(text).not.toContain(id)
}

afterEach(() => {
  cleanup()
})

describe('DataSourcePage (1A split-pane bench)', () => {
  it('shows the split empty state, compact upload rules, and collapsible pitfalls', async () => {
    const view = render(
      <DataSourcePage
        listSources={async () => ({ ok: true, value: [] })}
        importSpreadsheet={vi.fn()}
        importSample={vi.fn()}
        commit={vi.fn()}
        createAdvanced={vi.fn()}
        cancel={async () => undefined}
        onCommitted={vi.fn()}
        onAdvanced={vi.fn()}
        t={t}
      />,
    )
    await waitFor(() => {
      expect(view.getByText('先用示例试一次')).toBeTruthy()
    })
    expect(view.getByText('选一份要问的数据')).toBeTruthy()
    expect(view.getByText(zh.splitLead)).toBeTruthy()
    const rule = view.getByText(zh.dropzoneRule)
    expect(rule.textContent).toContain('表头')
    expect(rule.textContent).toContain('.xlsx')
    expect(rule.textContent).toContain('50MB')
    expect(rule.textContent).toContain('20')
    expect(view.container.textContent).not.toMatch(/SQLite/)
    expectNoRuleIds(view.container.textContent ?? '')
    // Pitfalls start collapsed and expand on demand.
    expect(view.queryByText(zh.pitfallsTitle)).toBeNull()
    fireEvent.click(view.getByRole('button', { name: '避坑清单' }))
    expect(view.getByText(zh.pitfallsTitle)).toBeTruthy()
    expect(view.getByText(/第一行只能是列名/)).toBeTruthy()
    expect(view.getByText('下载填写模板')).toBeTruthy()
    expect(view.getByText('连接已有数据库')).toBeTruthy()
    const startButton = view.getByRole('button', { name: '开始提问' }) as HTMLButtonElement
    expect(startButton.disabled).toBe(true)
  })

  it('closes from the panel close control', async () => {
    const cancel = vi.fn(async () => undefined)
    const view = render(
      <DataSourcePage
        listSources={async () => ({ ok: true, value: [] })}
        importSpreadsheet={vi.fn()}
        importSample={vi.fn()}
        commit={vi.fn()}
        createAdvanced={vi.fn()}
        cancel={cancel}
        onCommitted={vi.fn()}
        onAdvanced={vi.fn()}
        t={t}
      />,
    )
    await waitFor(() => {
      expect(view.getByText('先用示例试一次')).toBeTruthy()
    })
    fireEvent.click(view.getByRole('button', { name: '关闭问数据' }))
    expect(cancel).toHaveBeenCalledTimes(1)
  })

  it('copies the fill-in template and says so', async () => {
    const writeText = vi.fn(async () => undefined)
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    const view = render(
      <DataSourcePage
        listSources={async () => ({ ok: true, value: [] })}
        importSpreadsheet={vi.fn()}
        importSample={vi.fn()}
        commit={vi.fn()}
        createAdvanced={vi.fn()}
        cancel={async () => undefined}
        onCommitted={vi.fn()}
        onAdvanced={vi.fn()}
        t={t}
      />,
    )
    fireEvent.click(view.getByText('下载填写模板'))
    await waitFor(() => {
      expect(view.getByText(/模板已复制/)).toBeTruthy()
    })
    expect(writeText).toHaveBeenCalled()
    vi.unstubAllGlobals()
  })

  it('reports a saved template file', async () => {
    vi.stubGlobal('showSaveFilePicker', async () => ({
      createWritable: async () => ({
        write: async () => undefined,
        close: async () => undefined,
      }),
    }))
    const view = render(
      <DataSourcePage
        listSources={async () => ({ ok: true, value: [] })}
        importSpreadsheet={vi.fn()}
        importSample={vi.fn()}
        commit={vi.fn()}
        createAdvanced={vi.fn()}
        cancel={async () => undefined}
        onCommitted={vi.fn()}
        onAdvanced={vi.fn()}
        t={t}
      />,
    )
    fireEvent.click(view.getByText('下载填写模板'))
    await waitFor(() => {
      expect(view.getByText(/模板已保存/)).toBeTruthy()
    })
    vi.unstubAllGlobals()
  })

  it('shows the template text when the clipboard is unavailable', async () => {
    vi.stubGlobal('navigator', {
      clipboard: { writeText: async () => { throw new Error('denied') } },
    })
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      value: () => false,
    })
    const view = render(
      <DataSourcePage
        listSources={async () => ({ ok: true, value: [] })}
        importSpreadsheet={vi.fn()}
        importSample={vi.fn()}
        commit={vi.fn()}
        createAdvanced={vi.fn()}
        cancel={async () => undefined}
        onCommitted={vi.fn()}
        onAdvanced={vi.fn()}
        t={t}
      />,
    )
    fireEvent.click(view.getByText('下载填写模板'))
    await waitFor(() => {
      expect(view.getByText(/请全选并复制/)).toBeTruthy()
    })
    expect(view.getByRole('textbox')).toBeTruthy()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('imports the sample, renders real sample rows, and commits from footer', async () => {
    const importSample = vi.fn(async () => ({
      ok: true as const,
      value: {
        source: { id: 'src-s', displayName: '示例：销售明细', kind: 'sample' as const, missing: false, warnings: [] },
        tables: [{
          name: '销售明细',
          rowCount: 20,
          columns: ['日期', '渠道'],
          sampleRows: [['2026-10-12', '门店']],
        }],
        warnings: [] as string[],
      },
    }))
    const commit = vi.fn(async () => ({ ok: true as const, value: { sessionId: 's-new' } }))
    const onCommitted = vi.fn()
    const view = render(
      <DataSourcePage
        listSources={async () => ({ ok: true, value: [] })}
        importSpreadsheet={vi.fn()}
        importSample={importSample}
        commit={commit}
        createAdvanced={vi.fn()}
        cancel={async () => undefined}
        onCommitted={onCommitted}
        onAdvanced={vi.fn()}
        t={t}
      />,
    )
    fireEvent.click(view.getByRole('button', { name: '先用示例试一次' }))
    await waitFor(() => {
      expect(view.getByText('2026-10-12')).toBeTruthy()
      expect(view.getByText('门店')).toBeTruthy()
      expect((view.getByRole('button', { name: '开始提问' }) as HTMLButtonElement).disabled).toBe(false)
    })
    fireEvent.click(view.getByRole('button', { name: '开始提问' }))
    await waitFor(() => {
      expect(commit).toHaveBeenCalled()
      expect(onCommitted).toHaveBeenCalledWith('s-new')
    })
  })

  it('disables upload when sqlite3 is missing and keeps the sample', async () => {
    const view = render(
      <DataSourcePage
        listSources={async () => ({ ok: true, value: [] })}
        importSpreadsheet={vi.fn()}
        importSample={vi.fn()}
        commit={vi.fn()}
        createAdvanced={vi.fn()}
        cancel={async () => undefined}
        onCommitted={vi.fn()}
        onAdvanced={vi.fn()}
        sqlite3Missing
        t={t}
      />,
    )
    await waitFor(() => {
      expect(view.getByText('这台电脑找不到 sqlite3，无法上传表格；仍可用示例。')).toBeTruthy()
    })
    expect((view.getByRole('button', { name: '上传表格' }) as HTMLButtonElement).disabled).toBe(true)
    expect((view.getByRole('button', { name: '先用示例试一次' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('keeps the sqlite3 alert id when a later import error appears', async () => {
    const view = render(
      <DataSourcePage
        listSources={async () => ({ ok: true, value: [] })}
        importSpreadsheet={vi.fn()}
        importSample={async () => ({
          ok: false as const,
          error: new RemoteError('session/ask-data-failed', 'csv must be UTF-8 or GB18030', { code: 'csv-encoding' }),
        })}
        commit={vi.fn()}
        createAdvanced={vi.fn()}
        cancel={async () => undefined}
        onCommitted={vi.fn()}
        onAdvanced={vi.fn()}
        sqlite3Missing
        t={t}
      />,
    )
    await waitFor(() => {
      expect(view.getByText('这台电脑找不到 sqlite3，无法上传表格；仍可用示例。')).toBeTruthy()
    })
    const sqlite3 = view.getByText('这台电脑找不到 sqlite3，无法上传表格；仍可用示例。')
    const sqlite3Id = sqlite3.getAttribute('id')
    expect(sqlite3Id).toBeTruthy()
    fireEvent.click(view.getByRole('button', { name: '先用示例试一次' }))
    await waitFor(() => {
      expect(view.getByText('改用示例')).toBeTruthy()
    })
    expect(view.getByText('CSV 编码不支持，请另存为 UTF-8 或 GB18030 再上传。').getAttribute('id')).toBeNull()
    expect(view.container.firstElementChild?.getAttribute('aria-describedby')).toBe(sqlite3Id)
  })

  it('clears a fresh import preview when a different listed source is picked', async () => {
    const view = render(
      <DataSourcePage
        listSources={async () => ({
          ok: true,
          value: [
            {
              id: 'src-s',
              displayName: '示例：销售明细',
              kind: 'sample',
              lastUsedAt: '2026-01-02T00:00:00.000Z',
              missing: false,
              warnings: [],
            },
            { id: 'src-2', displayName: 'other.csv', kind: 'import', missing: false, warnings: [] },
          ],
        })}
        importSpreadsheet={vi.fn()}
        importSample={async () => ({
          ok: true as const,
          value: {
            source: {
              id: 'src-s',
              displayName: '示例：销售明细',
              kind: 'sample' as const,
              missing: false,
              warnings: [],
            },
            tables: [{ name: '销售明细', rowCount: 1, columns: ['preview-col'] }],
            warnings: [],
          },
        })}
        commit={vi.fn()}
        createAdvanced={vi.fn()}
        cancel={async () => undefined}
        onCommitted={vi.fn()}
        onAdvanced={vi.fn()}
        t={t}
      />,
    )
    fireEvent.click(view.getByRole('button', { name: '先用示例试一次' }))
    await waitFor(() => {
      expect(view.getByText(/将按同一套规则入库/)).toBeTruthy()
      expect(view.getByText('preview-col')).toBeTruthy()
    })
    expect(view.queryByRole('button', { name: /other\.csv/ })).toBeNull()
    fireEvent.click(view.getByRole('tab', { name: /全部/ }))
    fireEvent.click(view.getByRole('button', { name: /other\.csv/ }))
    await waitFor(() => {
      expect(view.queryByText(/将按同一套规则入库/)).toBeNull()
      expect(view.getAllByRole('button', { name: '开始提问' })).toHaveLength(1)
    })
  })

  it('shows failure recovery as a sentence and offers the sample', async () => {
    const view = render(
      <DataSourcePage
        listSources={async () => ({ ok: true, value: [] })}
        importSpreadsheet={vi.fn()}
        importSample={async () => ({
          ok: false as const,
          error: new RemoteError('session/ask-data-failed', 'csv must be UTF-8 or GB18030', { code: 'csv-encoding' }),
        })}
        commit={vi.fn()}
        createAdvanced={vi.fn()}
        cancel={async () => undefined}
        onCommitted={vi.fn()}
        onAdvanced={vi.fn()}
        t={t}
      />,
    )
    fireEvent.click(view.getByRole('button', { name: '先用示例试一次' }))
    await waitFor(() => {
      expect(view.getByText('改用示例')).toBeTruthy()
    })
    expect(view.getByText('CSV 编码不支持，请另存为 UTF-8 或 GB18030 再上传。')).toBeTruthy()
    expectNoRuleIds(view.container.textContent ?? '')
  })

  it('distinguishes same-named sources with metadata, loads preview on demand, and never probes saved sources', async () => {
    const previewSource = vi.fn(async ({ sourceId }: { sourceId: string }) => {
      if (sourceId === 'src-dup-1') {
        return {
          ok: true as const,
          value: {
            source: {
              id: 'src-dup-1',
              displayName: '样品库存.csv',
              kind: 'import' as const,
              sourceFormat: 'csv',
              sizeBytes: 120 * 1024,
              lastUsedAt: '2026-11-30T10:15:00.000Z',
              missing: false,
              warnings: [],
            },
            tables: [{ name: '库存', rowCount: 3640, columns: ['日期', '商品'], sampleRows: [['2026-11-29', '样品 A']] }],
            warnings: [] as string[],
          },
        }
      }
      if (sourceId === 'src-dup-2') {
        return {
          ok: true as const,
          value: {
            source: {
              id: 'src-dup-2',
              displayName: '样品库存.csv',
              kind: 'import' as const,
              sourceFormat: 'csv',
              sizeBytes: 94 * 1024,
              lastUsedAt: '2026-11-19T08:00:00.000Z',
              missing: false,
              warnings: [],
            },
            tables: [{ name: '库存', rowCount: 2910, columns: ['日期', '商品'], sampleRows: [['2026-11-18', '样品 B']] }],
            warnings: [] as string[],
          },
        }
      }
      return { ok: true as const, value: null }
    })
    const view = render(
      <DataSourcePage
        listSources={async () => ({
          ok: true,
          value: [
            {
              id: 'src-dup-1',
              displayName: '样品库存.csv',
              kind: 'import',
              sourceFormat: 'csv',
              sizeBytes: 120 * 1024,
              lastUsedAt: '2026-11-30T10:15:00.000Z',
              missing: false,
              warnings: [],
            },
            {
              id: 'src-dup-2',
              displayName: '样品库存.csv',
              kind: 'import',
              sourceFormat: 'csv',
              sizeBytes: 94 * 1024,
              lastUsedAt: '2026-11-19T08:00:00.000Z',
              missing: false,
              warnings: [],
            },
            {
              id: 'saved:finance',
              displayName: '演示库存库',
              kind: 'saved',
              sourceFormat: 'postgres',
              databaseHint: 'demo_inventory',
              readonly: true,
              missing: false,
              warnings: [],
            },
          ],
        })}
        previewSource={previewSource}
        importSpreadsheet={vi.fn()}
        importSample={vi.fn()}
        commit={vi.fn()}
        createAdvanced={vi.fn()}
        cancel={async () => undefined}
        onCommitted={vi.fn()}
        onAdvanced={vi.fn()}
        t={t}
      />,
    )
    const duplicates = await view.findAllByRole('button', { name: /样品库存\.csv/ })
    expect(previewSource).not.toHaveBeenCalled()
    fireEvent.click(duplicates[0]!)
    await waitFor(() => {
      expect(view.getByText('样品 A')).toBeTruthy()
    })
    // Only the selected source was previewed; list stayed metadata-only.
    expect(previewSource).toHaveBeenCalledTimes(1)
    expect(previewSource).toHaveBeenCalledWith({ sourceId: 'src-dup-1' }, expect.any(AbortSignal))
    expect(view.getAllByText('120.0 KB').length).toBeGreaterThan(0)
    expect(view.getByText('94.0 KB')).toBeTruthy()
    expect(view.getByText('1 表 · 3,640 行')).toBeTruthy()

    // Selecting the second same-named source fetches its preview on demand.
    const dupButtons = view.getAllByRole('button', { name: /样品库存\.csv/ })
    fireEvent.click(dupButtons[1]!)
    await waitFor(() => {
      expect(view.getByText('样品 B')).toBeTruthy()
    })
    expect(previewSource).toHaveBeenCalledTimes(2)
    expect(previewSource).toHaveBeenLastCalledWith({ sourceId: 'src-dup-2' }, expect.any(AbortSignal))

    fireEvent.click(view.getByRole('tab', { name: /示例/ }))
    expect(view.queryByText('样品 B')).toBeNull()
    expect(view.queryByRole('table')).toBeNull()
    expect((view.getByRole('button', { name: '开始提问' }) as HTMLButtonElement).disabled).toBe(true)

    // Filter to saved databases and verify no previewSource call or fake rows occur.
    fireEvent.click(view.getByRole('tab', { name: '数据库 (1)' }))
    fireEvent.click(view.getByRole('button', { name: /演示库存库/ }))
    expect(view.getByText(zh.inspectorNoPreviewSaved)).toBeTruthy()
    expect(view.queryByRole('table')).toBeNull()
    expect(previewSource).toHaveBeenCalledTimes(2)

    // Search filters live and reports empty state when nothing matches.
    const search = view.getByPlaceholderText(zh.searchPlaceholder)
    fireEvent.change(search, { target: { value: 'no-such-source' } })
    expect(view.getByText(zh.noMatches)).toBeTruthy()
  })

  it('reuses cached import preview without re-fetching and fences stale preview responses', async () => {
    const resolvers = new Map<string, (value: { ok: true; value: { source: { id: string; displayName: string; kind: 'import'; missing: false; warnings: [] }; tables: [{ name: string; rowCount: number; columns: string[]; sampleRows: string[][] }]; warnings: [] } }) => void>()
    const signals = new Map<string, AbortSignal | undefined>()
    const previewSource = vi.fn(({ sourceId }: { sourceId: string }, signal?: AbortSignal) => {
      signals.set(sourceId, signal)
      return new Promise<{ ok: true; value: { source: { id: string; displayName: string; kind: 'import'; missing: false; warnings: [] }; tables: [{ name: string; rowCount: number; columns: string[]; sampleRows: string[][] }]; warnings: [] } }>((resolve) => {
        resolvers.set(sourceId, resolve)
      })
    })
    const view = render(
      <DataSourcePage
        listSources={async () => ({
          ok: true,
          value: [
            { id: 'src-a', displayName: 'alpha.csv', kind: 'import', missing: false, warnings: [] },
            { id: 'src-b', displayName: 'beta.csv', kind: 'import', missing: false, warnings: [] },
            { id: 'src-miss', displayName: 'gone.csv', kind: 'import', missing: true, warnings: [] },
          ],
        })}
        previewSource={previewSource}
        importSpreadsheet={vi.fn()}
        importSample={async () => ({
          ok: true as const,
          value: {
            source: { id: 'src-s', displayName: '示例：销售明细', kind: 'sample' as const, missing: false, warnings: [] },
            tables: [{ name: '销售明细', rowCount: 20, columns: ['日期'], sampleRows: [['2026-10-12']] }],
            warnings: [] as string[],
          },
        })}
        commit={vi.fn()}
        createAdvanced={vi.fn()}
        cancel={async () => undefined}
        onCommitted={vi.fn()}
        onAdvanced={vi.fn()}
        t={t}
      />,
    )
    fireEvent.click(await view.findByRole('button', { name: /alpha\.csv/ }))
    await waitFor(() => {
      expect(previewSource).toHaveBeenCalledWith({ sourceId: 'src-a' }, expect.any(AbortSignal))
    })
    // Rapidly switch to src-b before src-a resolves; src-a's signal aborts and its late reply is ignored.
    fireEvent.click(view.getByRole('button', { name: /beta\.csv/ }))
    await waitFor(() => {
      expect(previewSource).toHaveBeenCalledWith({ sourceId: 'src-b' }, expect.any(AbortSignal))
    })
    expect(signals.get('src-a')?.aborted).toBe(true)
    resolvers.get('src-b')?.({
      ok: true,
      value: {
        source: { id: 'src-b', displayName: 'beta.csv', kind: 'import', missing: false, warnings: [] },
        tables: [{ name: 'beta', rowCount: 4, columns: ['列'], sampleRows: [['来自B']] }],
        warnings: [],
      },
    })
    await waitFor(() => {
      expect(view.getByText('来自B')).toBeTruthy()
    })
    resolvers.get('src-a')?.({
      ok: true,
      value: {
        source: { id: 'src-a', displayName: 'alpha.csv', kind: 'import', missing: false, warnings: [] },
        tables: [{ name: 'alpha', rowCount: 9, columns: ['列'], sampleRows: [['来自A']] }],
        warnings: [],
      },
    })
    await new Promise((resolve) => { setTimeout(resolve, 20) })
    expect(view.getByText('来自B')).toBeTruthy()
    expect(view.queryByText('来自A')).toBeNull()

    // Missing source never calls previewSource.
    const countBeforeMissing = previewSource.mock.calls.length
    fireEvent.click(view.getByRole('button', { name: /gone\.csv/ }))
    expect(previewSource).toHaveBeenCalledTimes(countBeforeMissing)

    // Importing sample seeds the preview cache and does NOT call previewSource.
    fireEvent.click(view.getByRole('button', { name: '先用示例试一次' }))
    await waitFor(() => {
      expect(view.getByText('2026-10-12')).toBeTruthy()
    })
    expect(previewSource).toHaveBeenCalledTimes(countBeforeMissing)
  })

  it('commits the picked row and supports reselecting a missing source in the inspector', async () => {
    const importSpreadsheet = vi.fn(async () => ({
      ok: true as const,
      value: {
        source: { id: 'src-miss', displayName: 'b.csv', kind: 'import' as const, missing: false, warnings: ['merged-cells'] },
        tables: [{ name: 'sheet', rowCount: 1, columns: ['a'] }],
        warnings: ['merged-cells'] as string[],
      },
    }))
    const commit = vi.fn(async () => ({ ok: true as const, value: { sessionId: 's-pick' } }))
    const onCommitted = vi.fn()
    const view = render(
      <DataSourcePage
        listSources={async () => ({
          ok: true,
          value: [
            { id: 'src-1', displayName: 'sales.csv', kind: 'import', lastUsedAt: '2026-01-02T00:00:00.000Z', missing: false, warnings: [] },
            { id: 'src-miss', displayName: 'gone.csv', kind: 'import', lastUsedAt: '2026-01-01T00:00:00.000Z', missing: true, warnings: [] },
          ],
        })}
        importSpreadsheet={importSpreadsheet}
        importSample={vi.fn()}
        commit={commit}
        createAdvanced={vi.fn()}
        cancel={async () => undefined}
        onCommitted={onCommitted}
        onAdvanced={vi.fn()}
        t={t}
      />,
    )
    await waitFor(() => {
      expect(view.getByRole('button', { name: /sales\.csv/ })).toBeTruthy()
      expect(view.getByRole('button', { name: /gone\.csv/ })).toBeTruthy()
    })
    fireEvent.click(view.getByRole('button', { name: /gone\.csv/ }))
    expect(view.getByText(zh.inspectorMissingDetail)).toBeTruthy()
    expect((view.getByRole('button', { name: '开始提问' }) as HTMLButtonElement).disabled).toBe(true)

    fireEvent.click(view.getByRole('button', { name: '重新选文件' }))
    const input = view.container.querySelector('input[type="file"]') as HTMLInputElement
    const file = new File([new Uint8Array([97])], 'b.csv', { type: 'text/csv' })
    fireEvent.change(input, { target: { files: [file] } })
    await waitFor(() => {
      expect(importSpreadsheet).toHaveBeenCalledWith(expect.objectContaining({
        filename: 'b.csv',
        replaceSourceId: 'src-miss',
      }))
      expect(view.getByText(/有合并单元格，只取左上角/)).toBeTruthy()
      expect(view.getAllByRole('button', { name: '开始提问' })).toHaveLength(1)
    })
    fireEvent.click(view.getByRole('button', { name: '开始提问' }))
    await waitFor(() => {
      expect(commit).toHaveBeenCalledWith(expect.objectContaining({ sourceId: 'src-miss' }))
      expect(onCommitted).toHaveBeenCalledWith('s-pick')
    })
  })

  it('keeps one 开始提问 when preview and the source list name the same sample', async () => {
    const sample = {
      id: 'src-s',
      displayName: '示例：销售明细',
      kind: 'sample' as const,
      lastUsedAt: '2026-01-02T00:00:00.000Z',
      missing: false,
      warnings: [] as string[],
    }
    const view = render(
      <DataSourcePage
        listSources={async () => ({ ok: true, value: [sample] })}
        importSpreadsheet={vi.fn()}
        importSample={async () => ({
          ok: true as const,
          value: {
            source: sample,
            tables: [{ name: '销售明细', rowCount: 20, columns: ['日期'] }],
            warnings: [],
          },
        })}
        commit={vi.fn()}
        createAdvanced={vi.fn()}
        cancel={async () => undefined}
        onCommitted={vi.fn()}
        onAdvanced={vi.fn()}
        t={t}
      />,
    )
    await waitFor(() => {
      expect(view.getByRole('button', { name: /示例：销售明细/ })).toBeTruthy()
    })
    fireEvent.click(view.getByRole('button', { name: '先用示例试一次' }))
    await waitFor(() => {
      expect(view.getAllByRole('button', { name: '开始提问' })).toHaveLength(1)
    })
  })

  it('reopens the current session when the picked source is already bound', async () => {
    const commit = vi.fn()
    const onCommitted = vi.fn()
    const view = render(
      <DataSourcePage
        listSources={async () => ({
          ok: true,
          value: [{
            id: 'src-s',
            displayName: '示例：销售明细',
            kind: 'sample',
            lastUsedAt: '2026-01-02T00:00:00.000Z',
            missing: false,
            warnings: [],
          }],
        })}
        importSpreadsheet={vi.fn()}
        importSample={vi.fn()}
        commit={commit}
        createAdvanced={vi.fn()}
        cancel={async () => undefined}
        onCommitted={onCommitted}
        onAdvanced={vi.fn()}
        currentBound={{ sessionId: 's-bound', sourceId: 'src-s' }}
        t={t}
      />,
    )
    await waitFor(() => {
      expect(view.getByRole('button', { name: /示例：销售明细/ })).toBeTruthy()
    })
    fireEvent.click(view.getByRole('button', { name: '开始提问' }))
    await waitFor(() => {
      expect(onCommitted).toHaveBeenCalledWith('s-bound')
    })
    expect(commit).not.toHaveBeenCalled()
  })

  it('commits a different source without the already-bound session id', async () => {
    const commit = vi.fn(async () => ({ ok: true as const, value: { sessionId: 's-new' } }))
    const onCommitted = vi.fn()
    const view = render(
      <DataSourcePage
        listSources={async () => ({
          ok: true,
          value: [
            {
              id: 'src-s',
              displayName: '示例：销售明细',
              kind: 'sample',
              lastUsedAt: '2026-01-02T00:00:00.000Z',
              missing: false,
              warnings: [],
            },
            {
              id: 'src-csv',
              displayName: 'other.csv',
              kind: 'import',
              lastUsedAt: '2026-01-01T00:00:00.000Z',
              missing: false,
              warnings: [],
            },
          ],
        })}
        importSpreadsheet={vi.fn()}
        importSample={vi.fn()}
        commit={commit}
        createAdvanced={vi.fn()}
        cancel={async () => undefined}
        onCommitted={onCommitted}
        onAdvanced={vi.fn()}
        currentBound={{ sessionId: 's-bound', sourceId: 'src-s' }}
        t={t}
      />,
    )
    await waitFor(() => {
      expect(view.getByRole('button', { name: /other\.csv/ })).toBeTruthy()
    })
    fireEvent.click(view.getByRole('button', { name: /other\.csv/ }))
    fireEvent.click(view.getByRole('button', { name: '开始提问' }))
    await waitFor(() => {
      expect(commit).toHaveBeenCalledWith({ sourceId: 'src-csv' })
      expect(onCommitted).toHaveBeenCalledWith('s-new')
    })
  })

  it('opens an advanced session without committing', async () => {
    const createAdvanced = vi.fn(async () => ({ ok: true as const, value: { sessionId: 's-adv' } }))
    const onAdvanced = vi.fn()
    const view = render(
      <DataSourcePage
        listSources={async () => ({ ok: true, value: [] })}
        importSpreadsheet={vi.fn()}
        importSample={vi.fn()}
        commit={vi.fn()}
        createAdvanced={createAdvanced}
        cancel={async () => undefined}
        onCommitted={vi.fn()}
        onAdvanced={onAdvanced}
        workspaceId="ws-1"
        t={t}
      />,
    )
    fireEvent.click(view.getByRole('button', { name: '连接已有数据库' }))
    await waitFor(() => {
      expect(createAdvanced).toHaveBeenCalledWith({ workspaceId: 'ws-1' })
      expect(onAdvanced).toHaveBeenCalledWith('s-adv')
    })
  })

  it('uploads a file and commits with the blank session and workspace', async () => {
    const importSpreadsheet = vi.fn(async () => ({
      ok: true as const,
      value: {
        source: { id: 'src-up', displayName: 'a.csv', kind: 'import' as const, missing: false, warnings: [] },
        tables: [{ name: 'sheet', rowCount: 1, columns: ['a'] }],
        warnings: [] as string[],
      },
    }))
    const commit = vi.fn(async () => ({ ok: true as const, value: { sessionId: 's-up' } }))
    const onCommitted = vi.fn()
    const view = render(
      <DataSourcePage
        listSources={async () => ({ ok: true, value: [] })}
        importSpreadsheet={importSpreadsheet}
        importSample={vi.fn()}
        commit={commit}
        createAdvanced={vi.fn()}
        cancel={async () => undefined}
        onCommitted={onCommitted}
        onAdvanced={vi.fn()}
        currentBlankSessionId="s-blank"
        workspaceId="ws-1"
        t={t}
      />,
    )
    const input = view.container.querySelector('input[type="file"]') as HTMLInputElement
    const file = new File([new Uint8Array([97])], 'a.csv', { type: 'text/csv' })
    fireEvent.change(input, { target: { files: [file] } })
    await waitFor(() => {
      expect(importSpreadsheet).toHaveBeenCalled()
    })
    fireEvent.click(view.getByRole('button', { name: '开始提问' }))
    await waitFor(() => {
      expect(commit).toHaveBeenCalledWith({
        sourceId: 'src-up',
        sessionId: 's-blank',
        workspaceId: 'ws-1',
      })
      expect(onCommitted).toHaveBeenCalledWith('s-up')
    })
  })

  it('ignores an empty file change and recovers from a failed commit', async () => {
    const view = render(
      <DataSourcePage
        listSources={async () => ({ ok: true, value: [] })}
        importSpreadsheet={vi.fn()}
        importSample={async () => ({
          ok: true as const,
          value: {
            source: { id: 'src-s', displayName: '示例：销售明细', kind: 'sample' as const, missing: false, warnings: [] },
            tables: [{ name: '销售明细', rowCount: 1, columns: ['日期'] }],
            warnings: [] as string[],
          },
        })}
        commit={async () => ({
          ok: false as const,
          error: new RemoteError('session/ask-data-failed', 'bind-failed', { code: 'bind-failed' }),
        })}
        createAdvanced={vi.fn()}
        cancel={async () => undefined}
        onCommitted={vi.fn()}
        onAdvanced={vi.fn()}
        t={t}
      />,
    )
    const input = view.container.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(input, { target: { files: [] } })
    fireEvent.click(view.getByRole('button', { name: '先用示例试一次' }))
    await waitFor(() => {
      expect((view.getByRole('button', { name: '开始提问' }) as HTMLButtonElement).disabled).toBe(false)
    })
    fireEvent.click(view.getByRole('button', { name: '开始提问' }))
    await waitFor(() => {
      expect(view.getByText('把这份数据挂到会话上失败了，请再试一次。')).toBeTruthy()
    })
    fireEvent.click(view.getByRole('button', { name: '改用示例' }))
    await waitFor(() => {
      expect((view.getByRole('button', { name: '开始提问' }) as HTMLButtonElement).disabled).toBe(false)
    })
  })

  it('shows a failed advanced create and unknown warning ids', async () => {
    const view = render(
      <DataSourcePage
        listSources={async (signal) => {
          if (signal?.aborted === true) {
            return { ok: false as const, error: new RemoteError('gateway/cancelled', 'aborted', {}) }
          }
          return { ok: false as const, error: new RemoteError('gateway/internal', 'list failed', {}) }
        }}
        importSpreadsheet={vi.fn()}
        importSample={async () => ({
          ok: true as const,
          value: {
            source: { id: 'src-s', displayName: '示例：销售明细', kind: 'sample' as const, missing: false, warnings: [] },
            tables: [{ name: '销售明细', rowCount: 1, columns: ['日期'] }],
            warnings: ['unknown-warning'] as string[],
          },
        })}
        commit={vi.fn()}
        createAdvanced={async () => ({
          ok: false as const,
          error: new RemoteError('gateway/internal', 'no workspace', {}),
        })}
        cancel={async () => undefined}
        onCommitted={vi.fn()}
        onAdvanced={vi.fn()}
        t={t}
      />,
    )
    fireEvent.click(view.getByRole('button', { name: '连接已有数据库' }))
    await waitFor(() => {
      expect(view.getByText(/no workspace/)).toBeTruthy()
    })
    fireEvent.click(view.getByRole('button', { name: '先用示例试一次' }))
    await waitFor(() => {
      expect(view.getByText(/unknown-warning/)).toBeTruthy()
    })
  })

  it('ignores a listSources result after unmount', async () => {
    let finish!: (value: { ok: true; value: [] }) => void
    const held = new Promise<{ ok: true; value: [] }>((resolve) => { finish = resolve })
    const view = render(
      <DataSourcePage
        listSources={async () => held}
        importSpreadsheet={vi.fn()}
        importSample={vi.fn()}
        commit={vi.fn()}
        createAdvanced={vi.fn()}
        cancel={async () => undefined}
        onCommitted={vi.fn()}
        onAdvanced={vi.fn()}
        t={t}
      />,
    )
    view.unmount()
    finish({ ok: true, value: [] })
    await new Promise((resolve) => { setTimeout(resolve, 20) })
  })

  it('cancels without committing', async () => {
    const cancel = vi.fn(async () => undefined)
    const view = render(
      <DataSourcePage
        listSources={async () => ({ ok: true, value: [] })}
        importSpreadsheet={vi.fn()}
        importSample={vi.fn()}
        commit={vi.fn()}
        createAdvanced={vi.fn()}
        cancel={cancel}
        onCommitted={vi.fn()}
        onAdvanced={vi.fn()}
        t={t}
      />,
    )
    fireEvent.click(view.getByRole('button', { name: '上传表格' }))
    fireEvent.click(view.getByRole('button', { name: '取消' }))
    await waitFor(() => {
      expect(cancel).toHaveBeenCalled()
    })
  })
})

describe('AskDataChip', () => {
  it('opens the gate', () => {
    const openGate = vi.fn()
    const view = render(<AskDataChip openGate={openGate} t={t} />)
    fireEvent.click(view.getByRole('button', { name: '问数据' }))
    expect(openGate).toHaveBeenCalled()
    expect(sourceInitial('sales.csv')).toBe('s')
    expect(sourceInitial('')).toBe('?')
    expect(sourceHueIndex('sales.csv')).toBe(sourceHueIndex('sales.csv'))
  })
})

describe('encodeAskDataBytes', () => {
  it('encodes a known vector as canonical base64', () => {
    expect(encodeAskDataBytes(new Uint8Array([104, 105]))).toBe('aGk=')
  })

  it('chunks a payload larger than 32KiB', () => {
    const bytes = new Uint8Array(0x8000 + 3)
    bytes.set([1, 2, 3], 0x8000)
    expect(encodeAskDataBytes(bytes).length).toBeGreaterThan(0)
  })

  it('reads a File as Uint8Array', async () => {
    const file = new File([new Uint8Array([9, 8, 7])], 'a.csv')
    await expect(readFileBytes(file)).resolves.toEqual(new Uint8Array([9, 8, 7]))
  })
})

describe('PreviewPanel', () => {
  it('renders warning ids and switches multiple sheets without a start control', () => {
    const view = render(
      <PreviewPanel
        tables={[
          { name: 'sheet1', rowCount: 2, columns: ['日期', '金额'], sampleRows: [['2026-10-01', 120]] },
          { name: 'sheet2', rowCount: 1, columns: ['站点'], sampleRows: [['姑苏站']] },
        ]}
        warnings={['merged-cells']}
        t={t}
        warningText={id => id}
      />,
    )
    expect(view.getByText(/merged-cells/)).toBeTruthy()
    expect(view.getByText('2026-10-01')).toBeTruthy()
    expect(view.queryByText('开始提问')).toBeNull()
    fireEvent.click(view.getByRole('tab', { name: /sheet2/ }))
    expect(view.getByText('姑苏站')).toBeTruthy()
  })
})
