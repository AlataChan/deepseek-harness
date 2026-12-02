/** @vitest-environment jsdom */
/** Chip copy, picker leads, create-opens-upload, and chip geometry. */

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/react'
import { AskKnowledgeChip } from '../src/client/AskKnowledgeChip.tsx'
import { encodeAskKnowledgeBytes } from '../src/client/bytes.ts'
import {
  encodeIngestChunks,
  ingestFilenameExtension,
  ingestFilenameStem,
  isDefaultLibraryName,
  MAX_INGEST_CHUNK_BYTES,
  unusedLibraryName,
} from '../src/client/ingest-file.ts'
import { ingestFinishError, LibraryPicker, type LibraryPickerProps } from '../src/client/LibraryPicker.tsx'
import { formatDocumentCount, libraryHueIndex, libraryInitial } from '../src/client/library-initial.ts'
import { LibrarySettingsSection } from '../src/client/LibrarySettingsSection.tsx'
import { SourceIdentity } from '../src/client/SourceIdentity.tsx'
import { en, zh } from '../src/client/locales.ts'
const t = (key: keyof typeof zh) => zh[key]

afterEach(() => {
  cleanup()
})

function ingestRemotes() {
  return {
    beginIngest: vi.fn(async () => ({ ok: true as const, value: 'h1' })),
    appendIngestChunk: vi.fn(async () => ({ ok: true as const })),
    finishIngest: vi.fn(async () => ({ ok: true as const, value: { status: 'applied' as const } })),
  }
}

function renderPicker(overrides: Partial<LibraryPickerProps> = {}) {
  const remotes = ingestRemotes()
  const rendered = render(
    <LibraryPicker
      listLibraries={async () => ({ ok: true, value: [{ id: '1', displayName: '制度 A' }] })}
      createLibrary={async () => ({ ok: true, value: { id: '2', displayName: '新' } })}
      renameLibrary={async () => ({ ok: true })}
      removeLibrary={async () => ({ ok: true })}
      attach={async () => ({ ok: true })}
      listLibraryDocuments={async () => ({ ok: true, value: [] })}
      rememberSelection={() => {}}
      close={() => {}}
      t={t}
      {...remotes}
      {...overrides}
    />,
  )
  const dialogs = rendered.baseElement.querySelectorAll<HTMLElement>('[role="dialog"]')
  const root = dialogs.item(dialogs.length - 1) ?? rendered.baseElement
  const queries = within(root)
  return {
    view: {
      ...queries,
      unmount: rendered.unmount,
      container: root,
    },
    remotes,
  }
}

function fileInput(view: { container: HTMLElement }) {
  return view.container.querySelector('input[type="file"]') as HTMLInputElement
}

async function changeFile(view: { container: HTMLElement }, file: File | undefined) {
  await waitFor(() => {
    expect(fileInput(view)).toBeTruthy()
  })
  fireEvent.change(fileInput(view), { target: { files: file === undefined ? [] : [file] } })
}

async function changeFiles(view: { container: HTMLElement }, names: readonly string[]) {
  await waitFor(() => {
    expect(fileInput(view)).toBeTruthy()
  })
  fireEvent.change(fileInput(view), {
    target: { files: names.map(name => new File([new Uint8Array([97])], name)) },
  })
}

describe('ask-knowledge picker', () => {
  it('keeps English ingest copy next to the Chinese dictionary', () => {
    expect(en['chip.unbound']).toBe('Ask knowledge')
    expect(en['picker.uploadTitle']).toBe('Upload a local document')
    expect(en['picker.chooseFile']).toBe('Choose a local document')
    expect(en['picker.skipEmpty']).toBe('Skip and ask with an empty library')
    expect(en['batchQueued']).toBe('Queued')
    expect(en['batchRunning']).toBe('Working')
    expect(en['batchDone']).toBe('Added')
    expect(en['error.unsupportedType']).toBe('This file type cannot be ingested. Use .md, .txt, .html, .pdf, .docx, .csv, .json, or .xlsx.')
    expect(en['error.emptyPick']).toBe('The chosen file did not arrive. Choose it again.')
    expect(en['picker.uploadLead']).toContain('Spreadsheets fit ask-data better.')
    expect(en['ingest.converting']).toBe('Converting the document')
    expect(en['ingest.proposing']).toBe('Organizing entries')
    expect(en['ingest.applying']).toBe('Writing the knowledge library. This can take a few minutes.')
    expect(en['ingest.timeout']).toBe('Organizing this document took longer than the wait. Try again.')
    expect(en['ingest.deferred']).toBe('Nothing was written this time: the entries need a human confirmation first.')
    expect(en['ingest.failed']).toBe('The document was not written into the knowledge library.')
    expect(en['picker.emptyCreate']).toBe('+ New knowledge library')
    expect(en['picker.addDocument']).toBe('Add document')
    expect(en['picker.remove']).toBe('Delete')
    expect(en['picker.close']).toBe('Close the knowledge library')
    expect(en['picker.summary']).toBe('Hang a reusable document library. Spreadsheets belong in ask-data.')
    expect(en['picker.rulesToggle']).toBe('Rules')
    expect(en['picker.empty']).toBe('No knowledge libraries yet. Create one, or skip and ask with an empty library.')
    expect(en['picker.loading']).toBe('Loading knowledge libraries')
    expect(en['picker.typeLibrary']).toBe('Document library')
    expect(en['picker.documentCount']).toBe('{count} docs')
    expect(en['settings.removeFailed']).toBe('Could not remove the library from the list.')
    expect(en['picker.leadThicken']).toBe('Click a name to hang it. Add a document to put more material into that library. Delete removes it from the list.')
    expect(en['picker.leadDataMode']).toContain('data mode')
    expect(zh['picker.leadDataMode']).toContain('数据模式')
    expect(en['picker.create']).toBe('Untitled knowledge library')
    expect(isDefaultLibraryName('未命名知识库', '未命名知识库')).toBe(true)
    expect(isDefaultLibraryName('未命名知识库 4', '未命名知识库')).toBe(true)
    expect(isDefaultLibraryName('新建知识库', '未命名知识库')).toBe(true)
    expect(isDefaultLibraryName('新建知识库 2', '未命名知识库')).toBe(true)
    expect(isDefaultLibraryName('制度 A', '未命名知识库')).toBe(false)
    expect(ingestFinishError({ ok: true, value: { status: 'applied' } }, '失败', '超时')).toBe('失败')
    expect(ingestFinishError({ ok: true, value: { status: 'failed', error: '  ' } }, '失败', '超时')).toBe('失败')
    expect(ingestFinishError({ ok: true, value: { status: 'failed', error: 'sidecar timed out' } }, '失败', '超时')).toBe('超时')
    expect(en['error.terms']).toBe('Use 1 to 6 names, not a full sentence.')
    expect(unusedLibraryName(['未命名知识库'], '未命名知识库')).toBe('未命名知识库 2')
    expect(unusedLibraryName(['制度', '制度 2'], '制度')).toBe('制度 3')
    expect(unusedLibraryName(['制度'], '制度')).toBe('制度 2')
    expect(unusedLibraryName([], '制度')).toBe('制度')
    expect(ingestFilenameStem('制度.md')).toBe('制度')
    expect(ingestFilenameStem('notes')).toBe('notes')
    expect(ingestFilenameStem('.md')).toBe('')
    expect(ingestFilenameExtension('notes.MD')).toBe('.md')
    expect(ingestFilenameExtension('notes')).toBe('')
    expect(encodeIngestChunks(new Uint8Array())).toEqual([encodeAskKnowledgeBytes(new Uint8Array())])
    const wide = new Uint8Array(0x8001)
    wide.fill(65)
    expect(encodeAskKnowledgeBytes(wide).length).toBeGreaterThan(0)
  })

  it('shows 问知识 when unbound and the library name when bound', () => {
    const unbound = render(<AskKnowledgeChip openPicker={() => {}} t={t} />)
    expect(unbound.getByRole('button', { name: '问知识' })).toBeTruthy()
    unbound.unmount()
    const bound = render(<AskKnowledgeChip openPicker={() => {}} boundName="制度 A" t={t} />)
    expect(bound.getByRole('button', { name: '制度 A' })).toBeTruthy()
    expect(bound.getByText('制')).toBeTruthy()
    bound.unmount()
  })

  it('keeps chip geometry at 28px height and 16px radius', () => {
    const view = render(<AskKnowledgeChip openPicker={() => {}} t={t} />)
    const button = view.getByRole('button')
    expect(button.className).toMatch(/chip/)
    const source = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), '../src/client/AskKnowledgeChip.module.css'),
      'utf8',
    )
    expect(source).toContain('min-height: 28px')
    expect(source).toContain('border-radius: 16px')
  })

  it('shows the upload panel from the create control without an accept attribute', async () => {
    const { view } = renderPicker()
    await waitFor(() => {
      expect(view.getByRole('button', { name: '制度 A' })).toBeTruthy()
    })
    fireEvent.click(view.getByRole('button', { name: '+ 新建知识库' }))
    await waitFor(() => {
      expect(view.getByText('上传本地文档')).toBeTruthy()
    })
    const choose = view.getByText('选择本地文档')
    expect(choose.closest('[data-file-pick="library"]')?.contains(fileInput(view))).toBe(true)
    expect(getComputedStyle(fileInput(view)).display).not.toBe('none')
    expect(fileInput(view).hasAttribute('accept')).toBe(false)
  })

  it('closes from the panel close control in both panels', async () => {
    const close = vi.fn()
    const { view } = renderPicker({ close })
    await waitFor(() => {
      expect(view.getByRole('button', { name: '制度 A' })).toBeTruthy()
    })
    fireEvent.click(view.getByRole('button', { name: '关闭知识库' }))
    expect(close).toHaveBeenCalledTimes(1)
    fireEvent.click(view.getByRole('button', { name: '+ 新建知识库' }))
    await waitFor(() => {
      expect(view.getByText('上传本地文档')).toBeTruthy()
    })
    fireEvent.click(view.getByRole('button', { name: '关闭知识库' }))
    expect(close).toHaveBeenCalledTimes(2)
  })

  it('toasts when the upload picker closes without a File', async () => {
    const { view } = renderPicker()
    await waitFor(() => {
      expect(view.getByRole('button', { name: '制度 A' })).toBeTruthy()
    })
    fireEvent.click(view.getByRole('button', { name: '+ 新建知识库' }))
    await waitFor(() => {
      expect(fileInput(view)).toBeTruthy()
    })
    fireEvent.change(fileInput(view), { target: { files: [] } })
    await waitFor(() => {
      expect(view.getByText('没有读到所选文件，请再选一次。')).toBeTruthy()
    })
  })

  it('ignores a File that arrives after the native picker reports cancel', async () => {
    const beginIngest = vi.fn(async () => ({ ok: true as const, value: 'h1' }))
    const { view } = renderPicker({ beginIngest })
    await waitFor(() => {
      expect(view.getByRole('button', { name: '制度 A' })).toBeTruthy()
    })
    fireEvent.click(view.getByRole('button', { name: '+ 新建知识库' }))
    await waitFor(() => {
      expect(fileInput(view)).toBeTruthy()
    })
    const input = fileInput(view)
    fireEvent.click(input)
    fireEvent(input, new Event('cancel', { bubbles: true }))
    fireEvent.change(input, { target: { files: [new File([new Uint8Array([97])], 'notes.md')] } })
    expect(beginIngest).not.toHaveBeenCalled()
  })

  it('drops a second change while the first File is still being accepted', async () => {
    const beginIngest = vi.fn(async () => ({ ok: true as const, value: 'h1' }))
    const { view } = renderPicker({ beginIngest })
    await waitFor(() => {
      expect(view.getByRole('button', { name: '制度 A' })).toBeTruthy()
    })
    fireEvent.click(view.getByRole('button', { name: '+ 新建知识库' }))
    await waitFor(() => {
      expect(fileInput(view)).toBeTruthy()
    })
    const input = fileInput(view)
    fireEvent.change(input, { target: { files: [new File([new Uint8Array([97])], '第一份.md')] } })
    fireEvent.change(input, { target: { files: [new File([new Uint8Array([98])], '第二份.md')] } })
    await waitFor(() => {
      expect(beginIngest).toHaveBeenCalledTimes(1)
      expect(beginIngest).toHaveBeenCalledWith('2', '第一份.md')
    })
  })

  it('does not toast emptyPick after a File arrives and the input clears', async () => {
    const beginIngest = vi.fn(async () => ({ ok: true as const, value: 'h1' }))
    const { view } = renderPicker({ beginIngest })
    await waitFor(() => {
      expect(view.getByRole('button', { name: '制度 A' })).toBeTruthy()
    })
    fireEvent.click(view.getByRole('button', { name: '+ 新建知识库' }))
    await waitFor(() => {
      expect(fileInput(view)).toBeTruthy()
    })
    const input = fileInput(view)
    const file = new File([new Uint8Array([97])], '测试文档.docx')
    fireEvent.input(input, { target: { files: [file] } })
    await Promise.resolve()
    fireEvent.change(input, { target: { files: [] } })
    await waitFor(() => {
      expect(beginIngest).toHaveBeenCalledWith('2', '测试文档.docx')
    })
    expect(view.queryByText('没有读到所选文件，请再选一次。')).toBeNull()
  })

  it('prints the three locked lead sentences', async () => {
    const listLibraries = vi.fn(async () => ({ ok: true as const, value: [{ id: '1', displayName: '制度 A' }] }))
    const { view } = renderPicker({ listLibraries })
    await waitFor(() => {
      expect(view.getByText('挂上一个可复用的文档库；表格请走问数据。')).toBeTruthy()
    })
    expect(view.container.getAttribute('role')).toBe('dialog')
    expect(view.getByRole('heading', { name: '选一个知识库' })).toBeTruthy()
    fireEvent.click(view.getByRole('button', { name: '规则' }))
    expect(view.getByText('问数据是这一次问一张表，问完锁在这个会话。')).toBeTruthy()
    expect(view.getByText('知识库是问一套会变厚的材料，换会话还能用。')).toBeTruthy()
    expect(view.getByText('挂上库不是换成另一种助理，默认仍是标准模式，只是多了检索工具。')).toBeTruthy()
    expect(view.getByText('点库名挂到这个会话。点添加文档，往这个库再放一份材料。点删除，从名单去掉。')).toBeTruthy()
    expect(view.getByRole('button', { name: '制度 A' })).toBeTruthy()
    expect(view.getByText('文档库')).toBeTruthy()
  })

  it('prints a document count on a picker row', async () => {
    const { view } = renderPicker({
      listLibraries: async () => ({ ok: true, value: [{ id: '1', displayName: '制度 A', documentCount: 12 }] }),
    })
    await waitFor(() => {
      expect(view.getByText('12 篇')).toBeTruthy()
    })
    expect(libraryInitial('制度 A')).toBe('制')
    expect(libraryInitial('')).toBe('?')
    expect(libraryHueIndex('制度 A')).toBe(libraryHueIndex('制度 A'))
    expect(formatDocumentCount('{count} docs', 3)).toBe('3 docs')
  })

  it('omits the document count when the template is missing', () => {
    const view = render(<SourceIdentity name="制度 A" badge="文档库" documentCount={3} />)
    expect(view.queryByText('3')).toBeNull()
    expect(view.queryByText('3 篇')).toBeNull()
    expect(view.getByText('制')).toBeTruthy()
    expect(view.getByText('文档库')).toBeTruthy()
    view.unmount()
  })

  it('shows a loading skeleton then an empty catalog', async () => {
    let resolveList: ((value: { ok: true; value: [] }) => void) | undefined
    const { view } = renderPicker({
      listLibraries: () => new Promise((resolve) => { resolveList = resolve }),
    })
    expect(view.getByLabelText('正在加载知识库')).toBeTruthy()
    resolveList?.({ ok: true, value: [] })
    await waitFor(() => {
      expect(view.getByText('还没有知识库。新建一个，或先空着开始提问。')).toBeTruthy()
    })
    expect(view.queryByLabelText('正在加载知识库')).toBeNull()
  })

  it('closes the modal on Escape', async () => {
    const close = vi.fn()
    const { view } = renderPicker({ close })
    await waitFor(() => {
      expect(view.container.getAttribute('role')).toBe('dialog')
    })
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('keeps same-named libraries distinct from the create control', async () => {
    const { view } = renderPicker({
      listLibraries: async () => ({
        ok: true,
        value: [
          { id: 'a', displayName: '新建知识库' },
          { id: 'b', displayName: '新建知识库' },
          { id: 'c', displayName: '新建知识库' },
        ],
      }),
    })
    await waitFor(() => {
      expect(view.getAllByRole('button', { name: '新建知识库' })).toHaveLength(3)
    })
    expect(view.getByRole('button', { name: '+ 新建知识库' })).toBeTruthy()
  })

  it('lists library documents, honestly describes focus selection, and attaches with remembered docs', async () => {
    const attach = vi.fn(async () => ({ ok: true as const }))
    const rememberSelection = vi.fn()
    const close = vi.fn()
    const { view } = renderPicker({
      attach,
      rememberSelection,
      close,
      listLibraryDocuments: async () => ({ ok: true, value: ['raw/制度.md', 'raw/会议.md'] }),
    })
    await waitFor(() => {
      expect(view.getByText('制度')).toBeTruthy()
    })
    expect(view.getByText('会议')).toBeTruthy()
    // Switch to focus-documents tab and verify honest retrieval-scope note.
    fireEvent.click(view.getByRole('tab', { name: '标记重点文档' }))
    expect(view.getByText(zh['picker.selectHint'])).toBeTruthy()
    fireEvent.click(view.getAllByRole('checkbox')[0]!)
    fireEvent.click(view.getByRole('button', { name: '挂载知识库并标记 1 篇' }))
    await waitFor(() => {
      expect(attach).toHaveBeenCalledWith('1')
    })
    expect(rememberSelection).toHaveBeenCalledWith(['raw/制度.md'])
    expect(close).toHaveBeenCalled()
  })

  it('hangs the whole library in one click without recording focused documents', async () => {
    const attach = vi.fn(async () => ({ ok: true as const }))
    const rememberSelection = vi.fn()
    const { view } = renderPicker({
      attach,
      rememberSelection,
      listLibraryDocuments: async () => ({ ok: true, value: ['raw/制度.md'] }),
    })
    await waitFor(() => {
      expect(view.getByText('制度')).toBeTruthy()
    })
    fireEvent.click(view.getByRole('button', { name: '挂载整个知识库（1 篇）' }))
    await waitFor(() => {
      expect(rememberSelection).toHaveBeenCalledWith([])
    })
    expect(attach).toHaveBeenCalledWith('1')
  })

  it('reports document load failures in the right pane without losing library selection', async () => {
    const { view } = renderPicker({
      listLibraryDocuments: async () => ({ ok: false, error: { message: '读不到' } }),
    })
    await waitFor(() => {
      expect(view.getByText('读不到')).toBeTruthy()
    })
    expect(view.getByRole('button', { name: '制度 A' })).toBeTruthy()
  })

  it('reports an empty library in the document pane', async () => {
    const { view } = renderPicker({
      listLibraryDocuments: async () => ({ ok: true, value: [] }),
    })
    await waitFor(() => {
      expect(view.getByText('这个库还没有文档。先添加文档，或直接挂整个库。')).toBeTruthy()
    })
  })

  it('uses modern listDocuments with original names, actual searchability, lifecycle statuses, and independent duplicate selection', async () => {
    const legacyList = vi.fn(async () => ({ ok: true as const, value: ['doc-internal-uuid.md'] }))
    const attach = vi.fn(async () => ({ ok: true as const, value: { sessionId: 's-modern' } }))
    const rememberSelection = vi.fn()
    const { view } = renderPicker({
      attach,
      rememberSelection,
      listLibraryDocuments: legacyList,
      listDocuments: async () => ({
        ok: true,
        value: [
          {
            id: 'doc-dup-1',
            libraryId: '1',
            filename: '季度复盘.md',
            originalAvailable: true,
            searchable: true,
            status: 'paused',
            stage: 'awaiting_approval',
          },
          {
            id: 'doc-dup-2',
            libraryId: '1',
            filename: '季度复盘.md',
            originalAvailable: true,
            searchable: false,
            status: 'active',
            stage: 'conversion',
          },
          {
            id: 'doc-failed',
            libraryId: '1',
            filename: '扫描件.pdf',
            originalAvailable: true,
            searchable: false,
            status: 'failed',
            stage: 'conversion',
          },
        ],
      }),
    })
    await waitFor(() => {
      expect(view.getAllByText('季度复盘.md')).toHaveLength(2)
    })
    expect(legacyList).not.toHaveBeenCalled()
    expect(view.container.textContent).not.toContain('doc-dup-1')
    expect(view.container.textContent).not.toContain('doc-internal-uuid')

    const rows = view.getAllByRole('listitem')
    expect(rows).toHaveLength(3)
    expect(within(rows[0]!).getByText(zh['picker.docSearchable'])).toBeTruthy()
    expect(within(rows[0]!).getByText(zh['docs.statusAwaitingApproval'])).toBeTruthy()
    expect(within(rows[0]!).getByText('MD')).toBeTruthy()

    // Pending converting document is not labeled searchable.
    expect(within(rows[1]!).queryByText(zh['picker.docSearchable'])).toBeNull()
    expect(within(rows[1]!).getByText(zh['docs.statusConverting'])).toBeTruthy()

    // Failed non-searchable PDF is not labeled searchable.
    expect(within(rows[2]!).queryByText(zh['picker.docSearchable'])).toBeNull()
    expect(within(rows[2]!).getByText(zh['docs.statusFailed'])).toBeTruthy()
    expect(within(rows[2]!).getByText('PDF')).toBeTruthy()

    // Switch to focus mode and verify duplicate original filenames toggle independently.
    fireEvent.click(view.getByRole('tab', { name: '标记重点文档' }))
    const checkboxes = view.getAllByRole('checkbox') as HTMLInputElement[]
    fireEvent.click(checkboxes[1]!)
    expect(checkboxes[0]!.checked).toBe(false)
    expect(checkboxes[1]!.checked).toBe(true)

    fireEvent.click(checkboxes[0]!)
    expect(checkboxes[0]!.checked).toBe(true)
    expect(checkboxes[1]!.checked).toBe(true)

    fireEvent.click(checkboxes[1]!)
    expect(checkboxes[0]!.checked).toBe(true)
    expect(checkboxes[1]!.checked).toBe(false)

    fireEvent.click(checkboxes[1]!)
    fireEvent.click(view.getByRole('button', { name: '挂载知识库并标记 2 篇' }))
    await waitFor(() => {
      expect(attach).toHaveBeenCalledWith('1')
      expect(rememberSelection).toHaveBeenCalledWith(
        [
          { id: 'doc-dup-1', name: '季度复盘.md' },
          { id: 'doc-dup-2', name: '季度复盘.md' },
        ],
        's-modern',
      )
    })
  })

  it('maps every modern document lifecycle state, fallback filename, and modern load failure honestly', async () => {
    const { view } = renderPicker({
      listDocuments: async () => ({
        ok: true,
        value: [
          { id: 'd-chunk', filename: '分块中.md', originalAvailable: true, searchable: false, status: 'queued', stage: 'chunking' },
          { id: 'd-enrich', filename: '提取中.md', originalAvailable: true, searchable: true, status: 'active', stage: 'enriching' },
          { id: 'd-paused', filename: '暂停中.md', originalAvailable: true, searchable: false, status: 'paused', stage: 'paused' },
          { id: 'd-done', filename: '已完成.md', originalAvailable: true, searchable: true, status: 'completed', wikiReady: true },
          { id: 'd-incomplete', filename: '待核验.md', originalAvailable: true, searchable: true, status: 'completed', wikiReady: false },
          { id: 'd-cancelled', filename: '已取消.md', originalAvailable: true, searchable: false, status: 'cancelled' },
          { id: 'd-saved', filename: '仅保存.md', originalAvailable: true, searchable: false, status: 'retained' },
          { id: 'd-missing', filename: '缺失件.md', originalAvailable: false, searchable: false, status: 'retained' },
          { id: 'raw/旧制度.md', filename: 'raw/旧制度.md', originalAvailable: false, searchable: true, status: 'retained' },
          { id: 'raw/无名.md', filename: '   ', originalAvailable: true, searchable: true, status: 'retained' },
        ],
      }),
    })
    await waitFor(() => {
      expect(view.getByText('分块中.md')).toBeTruthy()
    })
    const rows = view.getAllByRole('listitem')
    expect(within(rows[0]!).getByText(zh['docs.statusChunking'])).toBeTruthy()
    expect(within(rows[0]!).queryByText(zh['picker.docSearchable'])).toBeNull()
    expect(within(rows[1]!).getByText(zh['docs.statusEnriching'])).toBeTruthy()
    expect(within(rows[1]!).getByText(zh['picker.docSearchable'])).toBeTruthy()
    expect(within(rows[2]!).getByText(zh['docs.statusPaused'])).toBeTruthy()
    expect(within(rows[2]!).queryByText(zh['picker.docSearchable'])).toBeNull()
    expect(within(rows[3]!).getByText(zh['docs.statusCompleted'])).toBeTruthy()
    expect(within(rows[4]!).getByText(zh['docs.statusWikiIncomplete'])).toBeTruthy()
    expect(within(rows[5]!).getByText(zh['docs.statusCancelled'])).toBeTruthy()
    expect(within(rows[6]!).getByText(zh['docs.originalSaved'])).toBeTruthy()
    expect(within(rows[6]!).queryByText(zh['picker.docSearchable'])).toBeNull()
    expect(within(rows[7]!).getByText(zh['docs.originalUnavailable'])).toBeTruthy()
    expect(within(rows[7]!).queryByText(zh['picker.docSearchable'])).toBeNull()
    expect(within(rows[8]!).getByText('旧制度')).toBeTruthy()
    expect(within(rows[8]!).getByText(zh['picker.docSearchable'])).toBeTruthy()
    expect(within(rows[9]!).getByText('无名')).toBeTruthy()
    view.unmount()

    const failed = renderPicker({
      listDocuments: async () => ({ ok: false, error: { message: '现代列表失败' } }),
    }).view
    await waitFor(() => {
      expect(failed.getByText('现代列表失败')).toBeTruthy()
    })
    failed.unmount()

    const fallbackFailed = renderPicker({
      listDocuments: async () => ({ ok: false }),
    }).view
    await waitFor(() => {
      expect(fallbackFailed.getByText(zh['error.docsFailed'])).toBeTruthy()
    })
  })

  it('searches libraries and renames one via the portaled overflow menu', async () => {
    const renameLibrary = vi.fn(async () => ({ ok: true as const }))
    const { view } = renderPicker({
      renameLibrary,
      listLibraries: async () => ({
        ok: true,
        value: [
          { id: '1', displayName: '华东政策库', documentCount: 2 },
          { id: '2', displayName: '志愿者手册', documentCount: 1 },
        ],
      }),
    })
    await waitFor(() => {
      expect(view.getByRole('button', { name: '华东政策库' })).toBeTruthy()
    })
    const search = view.getByLabelText(zh['picker.searchPlaceholder'])
    fireEvent.change(search, { target: { value: '志愿者' } })
    expect(view.queryByRole('button', { name: '华东政策库' })).toBeNull()
    expect(view.getByRole('button', { name: '志愿者手册' })).toBeTruthy()
    fireEvent.change(search, { target: { value: '不存在' } })
    expect(view.getByText(zh['picker.noMatches'])).toBeTruthy()
    fireEvent.change(search, { target: { value: '' } })

    fireEvent.click(view.getByRole('button', { name: '更多操作: 华东政策库' }))
    const menuItem = await waitFor(() => {
      const item = document.body.querySelector('[role="menuitem"]')
      expect(item).toBeTruthy()
      return [...document.body.querySelectorAll('[role="menuitem"]')].find(el => el.textContent?.includes('重命名知识库'))
    })
    expect(menuItem).toBeTruthy()
    fireEvent.click(menuItem!)
    const input = view.getByLabelText(zh['picker.renamePlaceholder'])
    fireEvent.change(input, { target: { value: '华东合规资料库' } })
    fireEvent.click(view.getByRole('button', { name: zh['picker.renameSave'] }))
    await waitFor(() => {
      expect(renameLibrary).toHaveBeenCalledWith('1', '华东合规资料库')
      expect(view.getByRole('button', { name: '华东合规资料库' })).toBeTruthy()
    })
  })

  it('resets focus markers across menu actions, clears markers on upload/skip, and deduplicates pending attach clicks', async () => {
    const rememberSelection = vi.fn()
    const attachDeferred = Promise.withResolvers<{ ok: true; value: { sessionId: string } }>()
    const attach = vi.fn(() => attachDeferred.promise)
    const { view } = renderPicker({
      attach,
      rememberSelection,
      listLibraries: async () => ({
        ok: true,
        value: [
          { id: 'lib-a', displayName: '库 A', documentCount: 2 },
          { id: 'lib-b', displayName: '库 B', documentCount: 1 },
        ],
      }),
      listLibraryDocuments: async id => ({
        ok: true,
        value: id === 'lib-a' ? ['raw/a1.md', 'raw/a2.md'] : ['raw/b1.md'],
      }),
    })
    await waitFor(() => {
      expect(view.getByText('a1')).toBeTruthy()
    })
    // Select focus markers on Library A.
    fireEvent.click(view.getByRole('tab', { name: '标记重点文档' }))
    fireEvent.click(view.getAllByRole('checkbox')[0]!)
    expect(view.getByRole('button', { name: '挂载知识库并标记 1 篇' })).toBeTruthy()

    // Trigger Rename on Library B from its overflow menu: focus markers from A must reset.
    fireEvent.click(view.getByRole('button', { name: '更多操作: 库 B' }))
    const renameItem = await waitFor(() => {
      const found = [...document.body.querySelectorAll('[role="menuitem"]')].find(el => el.textContent?.includes('重命名知识库'))
      expect(found).toBeTruthy()
      return found!
    })
    fireEvent.click(renameItem)
    await waitFor(() => {
      expect(view.getByText('b1')).toBeTruthy()
    })
    // Back to whole-library default on Library B (no leaked A marker).
    const attachBtn = view.getByRole('button', { name: '挂载整个知识库（1 篇）' })
    fireEvent.click(attachBtn)
    fireEvent.click(attachBtn)
    expect(attach).toHaveBeenCalledTimes(1)
    expect(attach).toHaveBeenCalledWith('lib-b')
    attachDeferred.resolve({ ok: true, value: { sessionId: 's-target' } })
    await waitFor(() => {
      expect(rememberSelection).toHaveBeenCalledWith([], 's-target')
    })
    view.unmount()

    // Upload-skip also clears markers on the attached session.
    const skipRemember = vi.fn()
    const skipView = renderPicker({
      attach: async () => ({ ok: true, value: { sessionId: 's-skip' } }),
      rememberSelection: skipRemember,
    }).view
    await waitFor(() => {
      expect(skipView.getByRole('button', { name: '制度 A' })).toBeTruthy()
    })
    fireEvent.click(skipView.getByRole('button', { name: '+ 新建知识库' }))
    fireEvent.click(await skipView.findByRole('button', { name: '先空着，直接提问' }))
    await waitFor(() => {
      expect(skipRemember).toHaveBeenCalledWith([], 's-skip')
    })
  })

  it('lists libraries on the settings page and can remove one via the overflow menu', async () => {
    const removeLibrary = vi.fn(async () => ({ ok: true as const }))
    const view = render(
      <LibrarySettingsSection
        listLibraries={async () => ({ ok: true, value: [{ id: '1', displayName: '制度 A', documentCount: 2 }] })}
        removeLibrary={removeLibrary}
        t={t}
      />,
    )
    await waitFor(() => {
      expect(view.getByText('我的知识库')).toBeTruthy()
      expect(view.getByRole('button', { name: /制度 A/ })).toBeTruthy()
    })
    expect(view.getByText('文档库')).toBeTruthy()
    expect(view.getByText('2 篇')).toBeTruthy()
    fireEvent.click(view.getByRole('button', { name: zh['settings.moreActions'] }))
    const removeItem = await waitFor(() => {
      const found = [...document.body.querySelectorAll('[role="menuitem"]')].find(el => el.textContent?.includes('从名单移除'))
      expect(found).toBeTruthy()
      return found!
    })
    fireEvent.click(removeItem)
    await waitFor(() => {
      expect(removeLibrary).toHaveBeenCalledWith('1')
    })
  })

  it('shows list and attach errors without hanging a created library', async () => {
    const attach = vi.fn(async () => ({ ok: false as const, error: { message: '挂不上' } }))
    const listed = renderPicker({
      listLibraries: async () => ({ ok: false, error: {} }),
      createLibrary: async () => ({ ok: false, error: {} }),
      attach,
    })
    await waitFor(() => {
      expect(listed.view.getByText('还没有 API Key')).toBeTruthy()
    })
    listed.view.unmount()
    const close = vi.fn()
    let resolveList: ((value: { ok: true; value: { id: string; displayName: string }[] }) => void) | undefined
    const hanging = renderPicker({
      listLibraries: () => new Promise((resolve) => { resolveList = resolve }),
      close,
    })
    hanging.view.unmount()
    resolveList?.({ ok: true, value: [{ id: '1', displayName: '迟到' }] })
    const view = renderPicker({ attach, close }).view
    await waitFor(() => {
      expect(view.getByRole('button', { name: '制度 A' })).toBeTruthy()
    })
    fireEvent.click(view.getByRole('button', { name: /挂载整个知识库/ }))
    await waitFor(() => {
      expect(view.getByText('挂不上')).toBeTruthy()
    })
    fireEvent.click(view.getByRole('button', { name: '+ 新建知识库' }))
    await waitFor(() => {
      expect(view.getByText('上传本地文档')).toBeTruthy()
      expect(view.getByText('选一份文档写进这个知识库。可以用 .md、.txt、.html、.pdf、.docx、.csv、.json、.xlsx。表格更适合走问数据。')).toBeTruthy()
    })
    const choose = view.getByText('选择本地文档')
    expect(choose.closest('[data-file-pick="library"]')?.contains(fileInput(view))).toBe(true)
    expect(attach).not.toHaveBeenCalledWith('2')
    expect(close).not.toHaveBeenCalled()
    view.unmount()
    const createLibrary = vi.fn(async () => ({ ok: false as const, error: { message: '建不了' } }))
    const createFail = renderPicker({
      listLibraries: async () => ({ ok: true, value: [] }),
      createLibrary,
      attach: async () => ({ ok: false }),
    }).view
    await waitFor(() => {
      expect(createFail.getByRole('button', { name: '+ 新建知识库' })).toBeTruthy()
    })
    fireEvent.click(createFail.getByRole('button', { name: '+ 新建知识库' }))
    await waitFor(() => {
      expect(createFail.getByRole('button', { name: '先空着，直接提问' })).toBeTruthy()
    })
    expect(createLibrary).not.toHaveBeenCalled()
    fireEvent.click(createFail.getByRole('button', { name: '先空着，直接提问' }))
    await waitFor(() => {
      expect(createFail.getByText('建不了')).toBeTruthy()
      expect(createFail.getByRole('button', { name: '+ 新建知识库' })).toBeTruthy()
    })
    createFail.unmount()
    const createEmpty = renderPicker({
      createLibrary: async () => ({ ok: true }),
      attach: async () => ({ ok: false }),
    }).view
    await waitFor(() => {
      expect(createEmpty.getByRole('button', { name: '制度 A' })).toBeTruthy()
    })
    fireEvent.click(createEmpty.getByRole('button', { name: '+ 新建知识库' }))
    await waitFor(() => {
      expect(createEmpty.getByRole('button', { name: '先空着，直接提问' })).toBeTruthy()
    })
    fireEvent.click(createEmpty.getByRole('button', { name: '先空着，直接提问' }))
    await waitFor(() => {
      expect(createEmpty.getByText('还没有 API Key')).toBeTruthy()
    })
    fireEvent.click(createEmpty.getByRole('button', { name: /挂载整个知识库/ }))
    await waitFor(() => {
      expect(createEmpty.getByText('先在上方挂上一个知识库。')).toBeTruthy()
    })
  })

  it('opens the file dialog on create and hangs only after ingest', async () => {
    const close = vi.fn()
    const attach = vi.fn(async () => ({ ok: true as const }))
    const createLibrary = vi.fn(async () => ({ ok: true as const, value: { id: '2', displayName: '未命名知识库' } }))
    const renameLibrary = vi.fn(async () => ({ ok: true as const }))
    let resolveBegin: ((value: { ok: true; value: string }) => void) | undefined
    const beginIngest = vi.fn(() => new Promise<{ ok: true; value: string }>((resolve) => { resolveBegin = resolve }))
    const appendIngestChunk = vi.fn(async () => ({ ok: true as const }))
    const finishIngest = vi.fn(async () => ({ ok: true as const, value: { status: 'applied' as const } }))
    const { view } = renderPicker({
      attach,
      close,
      createLibrary,
      renameLibrary,
      beginIngest,
      appendIngestChunk,
      finishIngest,
    })
    await waitFor(() => {
      expect(view.getByRole('button', { name: '制度 A' })).toBeTruthy()
    })
    fireEvent.click(view.getByRole('button', { name: '+ 新建知识库' }))
    expect(createLibrary).not.toHaveBeenCalled()
    await waitFor(() => {
      expect(view.getByText('选择本地文档')).toBeTruthy()
    })
    await changeFile(view, undefined)
    expect(beginIngest).not.toHaveBeenCalled()
    expect(close).not.toHaveBeenCalled()
    const body = new Uint8Array(MAX_INGEST_CHUNK_BYTES + 5)
    body.fill(65)
    await changeFile(view, new File([body], '制度.md', { type: 'text/markdown' }))
    await waitFor(() => {
      expect(view.getByText('正在写入知识库，可能需要几分钟。')).toBeTruthy()
      expect(fileInput(view).disabled).toBe(true)
    })
    resolveBegin?.({ ok: true, value: 'h1' })
    await waitFor(() => {
      expect(beginIngest).toHaveBeenCalledWith('2', '制度.md')
      expect(appendIngestChunk).toHaveBeenCalledTimes(2)
      expect(finishIngest).toHaveBeenCalledWith('h1')
      expect(createLibrary).toHaveBeenCalledWith('未命名知识库')
      expect(renameLibrary).toHaveBeenCalledWith('2', '制度')
      expect(attach).toHaveBeenCalledWith('2')
      expect(close).toHaveBeenCalled()
    })
    view.unmount()
    const stemlessRename = vi.fn(async () => ({ ok: true as const }))
    const stemless = renderPicker({
      attach: async () => ({ ok: true }),
      close: () => {},
      renameLibrary: stemlessRename,
    }).view
    await waitFor(() => {
      expect(stemless.getByRole('button', { name: '制度 A' })).toBeTruthy()
    })
    fireEvent.click(stemless.getByRole('button', { name: '+ 新建知识库' }))
    await changeFile(stemless, new File([new Uint8Array([97])], '.md', { type: 'text/markdown' }))
    await waitFor(() => {
      expect(stemlessRename).toHaveBeenCalledWith('2', '未命名知识库')
    })
  })

  it('maps a desktop finish timeout to the ingest timeout copy', async () => {
    const finishIngest = vi.fn(async () => ({
      ok: false as const,
      error: { message: 'desktop API request session/finishAskKnowledgeIngest timed out' },
    }))
    const { view } = renderPicker({ finishIngest })
    await waitFor(() => {
      expect(view.getByRole('button', { name: '制度 A' })).toBeTruthy()
    })
    fireEvent.click(view.getByRole('button', { name: '+ 新建知识库' }))
    await changeFile(view, new File([new Uint8Array([97])], '意见.pdf', { type: 'application/pdf' }))
    await waitFor(() => {
      expect(finishIngest).toHaveBeenCalled()
      expect(view.getByText('整理这份文档超过了等待时间。请再试一次。')).toBeTruthy()
    })
  })

  it('waits for create before ingesting a file chosen during the dialog', async () => {
    let resolveCreate: ((value: { ok: true; value: { id: string; displayName: string } }) => void) | undefined
    const createLibrary = vi.fn(() => new Promise<{
      ok: true
      value: { id: string; displayName: string }
    }>((resolve) => {
      resolveCreate = resolve
    }))
    const { view, remotes } = renderPicker({ createLibrary })
    await waitFor(() => {
      expect(view.getByRole('button', { name: '制度 A' })).toBeTruthy()
    })
    fireEvent.click(view.getByRole('button', { name: '+ 新建知识库' }))
    await changeFile(view, new File([new Uint8Array([97])], 'a.md', { type: 'text/markdown' }))
    await changeFile(view, new File([new Uint8Array([98])], 'b.md', { type: 'text/markdown' }))
    expect(createLibrary).toHaveBeenCalledTimes(1)
    expect(remotes.beginIngest).not.toHaveBeenCalled()
    resolveCreate?.({ ok: true, value: { id: '2', displayName: '新' } })
    await waitFor(() => {
      expect(remotes.beginIngest).toHaveBeenCalledWith('2', 'a.md')
      expect(remotes.beginIngest).toHaveBeenCalledWith('2', 'b.md')
    })
    expect(createLibrary).toHaveBeenCalledTimes(1)
  })

  it('reuses a created draft when skip attach fails then a file is chosen', async () => {
    const createLibrary = vi.fn(async () => ({ ok: true as const, value: { id: '2', displayName: '未命名知识库' } }))
    const attach = vi.fn(async () => ({ ok: false as const, error: { message: '挂不上' } }))
    const { view, remotes } = renderPicker({ createLibrary, attach })
    await waitFor(() => {
      expect(view.getByRole('button', { name: '制度 A' })).toBeTruthy()
    })
    fireEvent.click(view.getByRole('button', { name: '+ 新建知识库' }))
    await waitFor(() => {
      expect(view.getByRole('button', { name: '先空着，直接提问' })).toBeTruthy()
    })
    fireEvent.click(view.getByRole('button', { name: '先空着，直接提问' }))
    await waitFor(() => {
      expect(view.getByText('挂不上')).toBeTruthy()
    })
    expect(createLibrary).toHaveBeenCalledTimes(1)
    await changeFile(view, new File([new Uint8Array([97])], 'notes.md', { type: 'text/markdown' }))
    await waitFor(() => {
      expect(remotes.beginIngest).toHaveBeenCalledWith('2', 'notes.md')
    })
    expect(createLibrary).toHaveBeenCalledTimes(1)
  })

  it('reopens the file dialog from the upload panel and skips an empty library', async () => {
    const close = vi.fn()
    const attach = vi.fn(async () => ({ ok: true as const }))
    const createLibrary = vi.fn(async () => ({ ok: true as const, value: { id: '2', displayName: '未命名知识库' } }))
    const { view, remotes } = renderPicker({ attach, close, createLibrary })
    await waitFor(() => {
      expect(view.getByRole('button', { name: '制度 A' })).toBeTruthy()
    })
    fireEvent.click(view.getByRole('button', { name: '+ 新建知识库' }))
    await waitFor(() => {
      expect(view.getByRole('button', { name: '先空着，直接提问' })).toBeTruthy()
    })
    const choose = view.getByText('选择本地文档')
    expect(choose.closest('[data-file-pick="library"]')?.contains(fileInput(view))).toBe(true)
    fireEvent.click(view.getByRole('button', { name: '先空着，直接提问' }))
    await waitFor(() => {
      expect(createLibrary).toHaveBeenCalledWith('未命名知识库')
      expect(attach).toHaveBeenCalledWith('2')
      expect(close).toHaveBeenCalled()
      expect(remotes.beginIngest).not.toHaveBeenCalled()
    })
    view.unmount()
    const skipAttach = vi.fn(async () => ({ ok: true as const }))
    let resolveCreate: ((value: { ok: false; error: { message: string } }) => void) | undefined
    const skipped = renderPicker({
      attach: skipAttach,
      createLibrary: () => new Promise((resolve) => { resolveCreate = resolve }),
    }).view
    await waitFor(() => {
      expect(skipped.getByRole('button', { name: '制度 A' })).toBeTruthy()
    })
    fireEvent.click(skipped.getByRole('button', { name: '+ 新建知识库' }))
    await waitFor(() => {
      expect(skipped.getByRole('button', { name: '先空着，直接提问' })).toBeTruthy()
    })
    fireEvent.click(skipped.getByRole('button', { name: '先空着，直接提问' }))
    resolveCreate?.({ ok: false, error: { message: '建不了' } })
    await waitFor(() => {
      expect(skipped.getByText('建不了')).toBeTruthy()
    })
    expect(skipAttach).not.toHaveBeenCalled()
  })

  it('accepts several files and ingests them one at a time into one library', async () => {
    const close = vi.fn()
    const createLibrary = vi.fn(async () => ({ ok: true as const, value: { id: '2', displayName: '未命名知识库' } }))
    const renameLibrary = vi.fn(async () => ({ ok: true as const }))
    const { view, remotes } = renderPicker({ close, createLibrary, renameLibrary })
    await waitFor(() => {
      expect(view.getByRole('button', { name: '制度 A' })).toBeTruthy()
    })
    fireEvent.click(view.getByRole('button', { name: '+ 新建知识库' }))
    await waitFor(() => {
      expect(fileInput(view)).toBeTruthy()
    })
    expect(fileInput(view).hasAttribute('multiple')).toBe(true)
    await changeFiles(view, ['第一份.md', '第二份.md'])
    await waitFor(() => {
      expect(remotes.beginIngest).toHaveBeenCalledTimes(2)
      expect(view.getAllByText('已入库')).toHaveLength(2)
      expect(close).toHaveBeenCalled()
    })
    expect(remotes.beginIngest).toHaveBeenNthCalledWith(1, '2', '第一份.md')
    expect(remotes.beginIngest).toHaveBeenNthCalledWith(2, '2', '第二份.md')
    expect(createLibrary).toHaveBeenCalledTimes(1)
    expect(renameLibrary).toHaveBeenCalledTimes(1)
    expect(renameLibrary).toHaveBeenCalledWith('2', '第一份')
  })

  it('queues the next file while one is still working', async () => {
    const pending: Array<() => void> = []
    const finishIngest = vi.fn(() => new Promise<{ ok: true; value: { status: 'applied' } }>((resolve) => {
      pending.push(() => { resolve({ ok: true, value: { status: 'applied' } }) })
    }))
    const { view } = renderPicker({ finishIngest })
    await waitFor(() => {
      expect(view.getByRole('button', { name: '制度 A' })).toBeTruthy()
    })
    fireEvent.click(view.getByRole('button', { name: '+ 新建知识库' }))
    await changeFiles(view, ['第一份.md', '第二份.md'])
    await waitFor(() => {
      expect(pending).toHaveLength(1)
    })
    expect(view.getByText('正在处理')).toBeTruthy()
    expect(view.getByText('排队中')).toBeTruthy()
    pending.shift()?.()
    await waitFor(() => {
      expect(pending).toHaveLength(1)
    })
    pending.shift()?.()
    await waitFor(() => {
      expect(view.getAllByText('已入库')).toHaveLength(2)
    })
  })

  it('keeps going after a failed file and reports that file alone', async () => {
    const beginIngest = vi.fn(async (_libraryId: string, filename: string) => filename === '坏.pdf'
      ? { ok: false as const, error: { message: '打不开' } }
      : { ok: true as const, value: 'h1' })
    const { view } = renderPicker({ beginIngest })
    await waitFor(() => {
      expect(view.getByRole('button', { name: '制度 A' })).toBeTruthy()
    })
    fireEvent.click(view.getByRole('button', { name: '+ 新建知识库' }))
    await changeFiles(view, ['一.md', '坏.pdf', '三.md'])
    await waitFor(() => {
      expect(beginIngest).toHaveBeenCalledTimes(3)
    })
    expect(view.getAllByText('已入库')).toHaveLength(2)
    expect(view.getByText('坏.pdf')).toBeTruthy()
    expect(view.getByText('打不开')).toBeTruthy()
  })

  it('survives a thrown transport error and keeps the queue moving', async () => {
    const beginIngest = vi.fn(async (_libraryId: string, filename: string) => {
      if (filename === '炸.md') throw new Error('传输中断')
      if (filename === '非错误.md') throw '连接被切断'
      if (filename === '切片失败.md') return { ok: true as const, value: 'h-slice-fail' }
      return { ok: true as const, value: 'h1' }
    })
    const abortIngest = vi.fn(async () => ({ ok: true as const }))
    const { view } = renderPicker({ beginIngest, abortIngest })
    await waitFor(() => {
      expect(view.getByRole('button', { name: '制度 A' })).toBeTruthy()
    })
    fireEvent.click(view.getByRole('button', { name: '+ 新建知识库' }))
    await waitFor(() => {
      expect(fileInput(view)).toBeTruthy()
    })
    const brokenSliceFile = new File([new Uint8Array([97])], '切片失败.md')
    vi.spyOn(brokenSliceFile, 'slice').mockImplementation(() => {
      throw new Error('切片读取失败')
    })
    fireEvent.change(fileInput(view), {
      target: {
        files: [
          new File([new Uint8Array([97])], '一.md'),
          new File([new Uint8Array([97])], '炸.md'),
          new File([new Uint8Array([97])], '非错误.md'),
          brokenSliceFile,
          new File([new Uint8Array([97])], '四.md'),
        ],
      },
    })
    await waitFor(() => {
      expect(beginIngest).toHaveBeenCalledTimes(5)
    })
    expect(abortIngest).toHaveBeenCalledWith('h-slice-fail')
    expect(view.getAllByText('已入库')).toHaveLength(2)
    expect(view.getByText('传输中断')).toBeTruthy()
    expect(view.getByText('切片读取失败')).toBeTruthy()
    // A thrown non-Error carries no trusted message, so it takes the generic copy.
    expect(view.getByText('文档没有写进知识库。')).toBeTruthy()
    expect(view.queryByText('连接被切断')).toBeNull()
  })

  it('treats a missing file list as no file chosen', async () => {
    const { view } = renderPicker()
    await waitFor(() => {
      expect(view.getByRole('button', { name: '制度 A' })).toBeTruthy()
    })
    fireEvent.click(view.getByRole('button', { name: '+ 新建知识库' }))
    await waitFor(() => {
      expect(fileInput(view)).toBeTruthy()
    })
    fireEvent.change(fileInput(view), { target: { files: null } })
    await waitFor(() => {
      expect(view.getByText('没有读到所选文件，请再选一次。')).toBeTruthy()
    })
  })

  it('stays open without binding when every queued file fails', async () => {
    const attach = vi.fn(async () => ({ ok: true as const }))
    const close = vi.fn()
    const beginIngest = vi.fn(async () => ({ ok: false as const, error: { message: '挂了' } }))
    const { view } = renderPicker({ attach, close, beginIngest })
    await waitFor(() => {
      expect(view.getByRole('button', { name: '制度 A' })).toBeTruthy()
    })
    fireEvent.click(view.getByRole('button', { name: '+ 新建知识库' }))
    await changeFiles(view, ['一.md', '二.md'])
    await waitFor(() => {
      expect(beginIngest).toHaveBeenCalledTimes(2)
    })
    expect(view.getAllByText('挂了')).toHaveLength(2)
    expect(attach).not.toHaveBeenCalled()
    expect(close).not.toHaveBeenCalled()
  })

  it('rejects an unsupported type and surfaces ingest failures without closing', async () => {
    const close = vi.fn()
    const createLibrary = vi.fn(async () => ({ ok: true as const, value: { id: '2', displayName: '未命名知识库' } }))
    const { view, remotes } = renderPicker({
      close,
      createLibrary,
      beginIngest: vi.fn(async () => ({ ok: false as const, error: {} })),
    })
    await waitFor(() => {
      expect(view.getByRole('button', { name: '制度 A' })).toBeTruthy()
    })
    fireEvent.click(view.getByRole('button', { name: '+ 新建知识库' }))
    await changeFile(view, new File([new Uint8Array([97])], 'notes.pptx'))
    await waitFor(() => {
      expect(view.getByText('这种文件还不能入库。请用 .md、.txt、.html、.pdf、.docx、.csv、.json 或 .xlsx。')).toBeTruthy()
    })
    expect(createLibrary).not.toHaveBeenCalled()
    expect(remotes.beginIngest).not.toHaveBeenCalled()
    view.unmount()
    const beginNamed = renderPicker({
      close,
      beginIngest: async () => ({ ok: false, error: { message: '打不开' } }),
    }).view
    await waitFor(() => {
      expect(beginNamed.getByRole('button', { name: '制度 A' })).toBeTruthy()
    })
    fireEvent.click(beginNamed.getByRole('button', { name: '+ 新建知识库' }))
    await changeFile(beginNamed, new File([new Uint8Array([97])], 'notes.md'))
    await waitFor(() => {
      expect(beginNamed.getByText('打不开')).toBeTruthy()
    })
    beginNamed.unmount()
    const beginFalse = renderPicker({
      close,
      beginIngest: vi.fn(async () => ({ ok: false as const, error: {} })),
    }).view
    await waitFor(() => {
      expect(beginFalse.getByRole('button', { name: '制度 A' })).toBeTruthy()
    })
    fireEvent.click(beginFalse.getByRole('button', { name: '+ 新建知识库' }))
    await changeFile(beginFalse, new File([new Uint8Array([97])], 'notes.md'))
    await waitFor(() => {
      expect(beginFalse.getByText('文档没有写进知识库。')).toBeTruthy()
    })
    beginFalse.unmount()
    const beginEmpty = renderPicker({
      close,
      beginIngest: async () => ({ ok: true }),
    }).view
    await waitFor(() => {
      expect(beginEmpty.getByRole('button', { name: '制度 A' })).toBeTruthy()
    })
    fireEvent.click(beginEmpty.getByRole('button', { name: '+ 新建知识库' }))
    await changeFile(beginEmpty, new File([new Uint8Array([97])], 'notes.md'))
    await waitFor(() => {
      expect(beginEmpty.getByText('文档没有写进知识库。')).toBeTruthy()
    })
    beginEmpty.unmount()
    const appendFail = renderPicker({
      close,
      appendIngestChunk: async () => ({ ok: false, error: { message: '块失败' } }),
    }).view
    await waitFor(() => {
      expect(appendFail.getByRole('button', { name: '制度 A' })).toBeTruthy()
    })
    fireEvent.click(appendFail.getByRole('button', { name: '+ 新建知识库' }))
    await changeFile(appendFail, new File([new Uint8Array([97])], 'notes.md'))
    await waitFor(() => {
      expect(appendFail.getByText('块失败')).toBeTruthy()
    })
    appendFail.unmount()
    const appendEmpty = renderPicker({
      close,
      appendIngestChunk: async () => ({ ok: false }),
    }).view
    await waitFor(() => {
      expect(appendEmpty.getByRole('button', { name: '制度 A' })).toBeTruthy()
    })
    fireEvent.click(appendEmpty.getByRole('button', { name: '+ 新建知识库' }))
    await changeFile(appendEmpty, new File([new Uint8Array([97])], 'notes.md'))
    await waitFor(() => {
      expect(appendEmpty.getByText('文档没有写进知识库。')).toBeTruthy()
    })
    appendEmpty.unmount()
    const finishFail = renderPicker({
      close,
      finishIngest: async () => ({ ok: false, error: { message: '写失败' } }),
    }).view
    await waitFor(() => {
      expect(finishFail.getByRole('button', { name: '制度 A' })).toBeTruthy()
    })
    fireEvent.click(finishFail.getByRole('button', { name: '+ 新建知识库' }))
    await changeFile(finishFail, new File([new Uint8Array([97])], 'notes.md'))
    await waitFor(() => {
      expect(finishFail.getByText('写失败')).toBeTruthy()
    })
    finishFail.unmount()
    const finishEmpty = renderPicker({
      close,
      finishIngest: async () => ({ ok: true }),
    }).view
    await waitFor(() => {
      expect(finishEmpty.getByRole('button', { name: '制度 A' })).toBeTruthy()
    })
    fireEvent.click(finishEmpty.getByRole('button', { name: '+ 新建知识库' }))
    await changeFile(finishEmpty, new File([new Uint8Array([97])], 'notes.md'))
    await waitFor(() => {
      expect(finishEmpty.getByText('文档没有写进知识库。')).toBeTruthy()
    })
    finishEmpty.unmount()
    const finishStatus = renderPicker({
      close,
      finishIngest: async () => ({ ok: true, value: { status: 'failed' as const } }),
    }).view
    await waitFor(() => {
      expect(finishStatus.getByRole('button', { name: '制度 A' })).toBeTruthy()
    })
    fireEvent.click(finishStatus.getByRole('button', { name: '+ 新建知识库' }))
    await changeFile(finishStatus, new File([new Uint8Array([97])], 'notes.md'))
    await waitFor(() => {
      expect(finishStatus.getByText('文档没有写进知识库。')).toBeTruthy()
    })
    finishStatus.unmount()
    const finishDetail = renderPicker({
      close,
      finishIngest: async () => ({
        ok: true,
        value: { status: 'failed' as const, error: '模型给出的词条格式不对，请再试一次。' },
      }),
    }).view
    await waitFor(() => {
      expect(finishDetail.getByRole('button', { name: '制度 A' })).toBeTruthy()
    })
    fireEvent.click(finishDetail.getByRole('button', { name: '+ 新建知识库' }))
    await changeFile(finishDetail, new File([new Uint8Array([97])], 'notes.md'))
    await waitFor(() => {
      expect(finishDetail.getByText('模型给出的词条格式不对，请再试一次。')).toBeTruthy()
    })
    expect(close).not.toHaveBeenCalled()
  })

  it('adds a document to an existing library without creating or renaming', async () => {
    const close = vi.fn()
    const attach = vi.fn(async () => ({ ok: true as const }))
    const createLibrary = vi.fn(async () => ({ ok: true as const, value: { id: '2', displayName: '未命名知识库' } }))
    const renameLibrary = vi.fn(async () => ({ ok: true as const }))
    const { view, remotes } = renderPicker({ attach, close, createLibrary, renameLibrary })
    await waitFor(() => {
      expect(view.getByRole('button', { name: '制度 A' })).toBeTruthy()
    })
    fireEvent.click(view.getByRole('button', { name: '添加文档' }))
    await waitFor(() => {
      expect(view.getByText('上传本地文档')).toBeTruthy()
    })
    expect(createLibrary).not.toHaveBeenCalled()
    await changeFile(view, new File([new Uint8Array([97])], 'notes.md', { type: 'text/markdown' }))
    await waitFor(() => {
      expect(remotes.beginIngest).toHaveBeenCalledWith('1', 'notes.md')
      expect(attach).toHaveBeenCalledWith('1')
      expect(close).toHaveBeenCalled()
    })
    expect(createLibrary).not.toHaveBeenCalled()
    expect(renameLibrary).not.toHaveBeenCalled()
  })

  it('renames an untitled library after a successful add and hangs skip on that row', async () => {
    const close = vi.fn()
    const attach = vi.fn(async () => ({ ok: true as const }))
    const createLibrary = vi.fn(async () => ({ ok: true as const, value: { id: '9', displayName: '不该建' } }))
    const renameLibrary = vi.fn(async () => ({ ok: true as const }))
    const { view, remotes } = renderPicker({
      attach,
      close,
      createLibrary,
      renameLibrary,
      listLibraries: async () => ({ ok: true, value: [{ id: '4', displayName: '未命名知识库 4' }] }),
    })
    await waitFor(() => {
      expect(view.getByRole('button', { name: '未命名知识库 4' })).toBeTruthy()
    })
    fireEvent.click(view.getByRole('button', { name: '添加文档' }))
    await changeFile(view, new File([new Uint8Array([97])], '意见.pdf', { type: 'application/pdf' }))
    await waitFor(() => {
      expect(remotes.beginIngest).toHaveBeenCalledWith('4', '意见.pdf')
      expect(renameLibrary).toHaveBeenCalledWith('4', '意见')
      expect(attach).toHaveBeenCalledWith('4')
    })
    expect(createLibrary).not.toHaveBeenCalled()
    view.unmount()
    const skipAttach = vi.fn(async () => ({ ok: true as const }))
    const skipped = renderPicker({
      attach: skipAttach,
      close,
      createLibrary,
      listLibraries: async () => ({ ok: true, value: [{ id: '1', displayName: '制度 A' }] }),
    }).view
    await waitFor(() => {
      expect(skipped.getByRole('button', { name: '制度 A' })).toBeTruthy()
    })
    fireEvent.click(skipped.getByRole('button', { name: '添加文档' }))
    await waitFor(() => {
      expect(skipped.getByRole('button', { name: '先空着，直接提问' })).toBeTruthy()
    })
    fireEvent.click(skipped.getByRole('button', { name: '先空着，直接提问' }))
    await waitFor(() => {
      expect(skipAttach).toHaveBeenCalledWith('1')
    })
    expect(createLibrary).not.toHaveBeenCalled()
  })

  it('reports a deferred ingest as not written and ignores a file after create fails', async () => {
    const close = vi.fn()
    const attach = vi.fn(async () => ({ ok: true as const }))
    const { view } = renderPicker({
      attach,
      close,
      finishIngest: async () => ({ ok: true, value: { status: 'deferred' as const, deferredCount: 1 } }),
    })
    await waitFor(() => {
      expect(view.getByRole('button', { name: '制度 A' })).toBeTruthy()
    })
    fireEvent.click(view.getByRole('button', { name: '+ 新建知识库' }))
    await changeFile(view, new File([new Uint8Array([97])], 'notes.md'))
    await waitFor(() => {
      expect(view.getByText('这次没有写进去，需要人工确认后才能入库。')).toBeTruthy()
    })
    expect(view.queryByText('已入库')).toBeNull()
    expect(attach).not.toHaveBeenCalled()
    expect(close).not.toHaveBeenCalled()
    view.unmount()
    const beginIngest = vi.fn(async () => ({ ok: true as const, value: 'h1' }))
    const failed = renderPicker({
      createLibrary: async () => ({ ok: false, error: { message: '建不了' } }),
      beginIngest,
    }).view
    await waitFor(() => {
      expect(failed.getByRole('button', { name: '制度 A' })).toBeTruthy()
    })
    fireEvent.click(failed.getByRole('button', { name: '+ 新建知识库' }))
    await changeFile(failed, new File([new Uint8Array([97])], 'notes.md'))
    await waitFor(() => {
      expect(failed.getByText('建不了')).toBeTruthy()
    })
    expect(beginIngest).not.toHaveBeenCalled()
  })

  it('leaves a settings row in place when remove fails and ignores a failed list', async () => {
    const clickSettingsRemove = async (view: { getByRole: (role: string, opts: { name: string }) => HTMLElement }) => {
      fireEvent.click(view.getByRole('button', { name: zh['settings.moreActions'] }))
      const removeItem = await waitFor(() => {
        const found = [...document.body.querySelectorAll('[role="menuitem"]')].find(el => el.textContent?.includes('从名单移除'))
        expect(found).toBeTruthy()
        return found!
      })
      fireEvent.click(removeItem)
    }

    const view = render(
      <LibrarySettingsSection
        listLibraries={async () => ({ ok: false })}
        removeLibrary={async () => ({ ok: false })}
        t={t}
      />,
    )
    await waitFor(() => {
      expect(view.getByText('我的知识库')).toBeTruthy()
    })
    expect(view.queryByRole('button', { name: /制度 A/ })).toBeNull()
    view.unmount()
    const populated = render(
      <LibrarySettingsSection
        listLibraries={async () => ({ ok: true, value: [{ id: '1', displayName: '制度 A' }] })}
        removeLibrary={async () => ({ ok: false })}
        t={t}
      />,
    )
    await waitFor(() => {
      expect(populated.getByRole('button', { name: /制度 A/ })).toBeTruthy()
    })
    await clickSettingsRemove(populated)
    await waitFor(() => {
      expect(populated.getByRole('button', { name: /制度 A/ })).toBeTruthy()
      expect(populated.getByText('没能从名单移除。')).toBeTruthy()
    })
    populated.unmount()
    const named = render(
      <LibrarySettingsSection
        listLibraries={async () => ({ ok: true, value: [{ id: '1', displayName: '制度 A' }] })}
        removeLibrary={async () => ({ ok: false, error: { message: '库正忙' } })}
        t={t}
      />,
    )
    await waitFor(() => {
      expect(named.getByRole('button', { name: /制度 A/ })).toBeTruthy()
    })
    await clickSettingsRemove(named)
    await waitFor(() => {
      expect(named.getByText('库正忙')).toBeTruthy()
    })
  })

  it('deletes a picker row via the overflow menu without hanging and shows a remove failure', async () => {
    const clickMenuDelete = async (view: { getByRole: (role: string, opts: { name: string }) => HTMLElement }) => {
      fireEvent.click(view.getByRole('button', { name: '更多操作: 制度 A' }))
      const deleteItem = await waitFor(() => {
        const items = [...document.body.querySelectorAll('[role="menuitem"]')]
        const found = items.find(item => item.textContent?.includes('删除'))
        expect(found).toBeTruthy()
        return found!
      })
      fireEvent.click(deleteItem)
    }

    const attach = vi.fn(async () => ({ ok: true as const }))
    const removeLibrary = vi.fn(async () => ({ ok: true as const }))
    const { view } = renderPicker({ attach, removeLibrary })
    await waitFor(() => {
      expect(view.getByRole('button', { name: '制度 A' })).toBeTruthy()
    })
    await clickMenuDelete(view)
    await waitFor(() => {
      expect(removeLibrary).toHaveBeenCalledWith('1')
      expect(view.queryByRole('button', { name: '制度 A' })).toBeNull()
    })
    expect(attach).not.toHaveBeenCalled()
    view.unmount()
    const failed = renderPicker({
      attach,
      removeLibrary: async () => ({ ok: false }),
    }).view
    await waitFor(() => {
      expect(failed.getByRole('button', { name: '制度 A' })).toBeTruthy()
    })
    await clickMenuDelete(failed)
    await waitFor(() => {
      expect(failed.getByRole('button', { name: '制度 A' })).toBeTruthy()
      expect(failed.getByText('没能从名单移除。')).toBeTruthy()
    })
    expect(attach).not.toHaveBeenCalled()
    failed.unmount()
    const named = renderPicker({
      attach,
      removeLibrary: async () => ({ ok: false, error: { message: '库正忙' } }),
    }).view
    await waitFor(() => {
      expect(named.getByRole('button', { name: '制度 A' })).toBeTruthy()
    })
    await clickMenuDelete(named)
    await waitFor(() => {
      expect(named.getByText('库正忙')).toBeTruthy()
    })
    expect(attach).not.toHaveBeenCalled()
  })
})

it('attaches retained searchable uploads while wiki extraction awaits spending approval', async () => {
  const attach = vi.fn(async () => ({ ok: true as const }))
  const close = vi.fn()
  const { view } = renderPicker({ attach, close,
    finishIngest: async () => ({ ok: true, value: { status: 'deferred', rawRelPath: 'raw/doc-unique.md', deferredCount: 1 } }),
  })
  fireEvent.click(await view.findByRole('button', { name: '+ 新建知识库' }))
  await changeFile(view, new File(['retained content'], 'retained.md', { type: 'text/markdown' }))
  await waitFor(() => { expect(attach).toHaveBeenCalled() })
  expect(close).toHaveBeenCalled()
})
