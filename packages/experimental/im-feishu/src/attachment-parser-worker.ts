/**
 * Confined one-shot attachment validation and parsing worker for the Linux tenant runtime.
 * Runs in a separate child process with scrubbed environment and bounded input/output ceilings.
 * Verifies actual file type via magic bytes and container structure before extracting bounded text
 * (PDF, DOCX/TXT/MD, XLSX/CSV/TSV) or verified image metadata (PNG/JPEG/WebP/GIF).
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu/attachment-parser-worker
 */

import { createHash } from 'node:crypto'
import { lstat, open, readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { inflateRawSync, inflateSync } from 'node:zlib'
import { z } from 'zod'

const workerJobSpecSchema = z.object({
  protocol: z.literal('im-attachment-parse-v1'),
  jobId: z.string().min(1),
  inputPath: z.string().min(1),
  outputPath: z.string().min(1),
  fileName: z.string().min(1).max(256),
  declaredKind: z.enum(['pdf', 'document', 'table', 'image']),
  declaredMimeType: z.string().min(1).max(256),
  maxRawBytes: z.number().int().positive().max(32 * 1024 * 1024),
  maxParsedTextChars: z.number().int().positive().max(262_144),
  maxTableRows: z.number().int().positive().max(2000),
  maxTableCols: z.number().int().positive().max(128),
  maxImagePixels: z.number().int().positive().max(64_000_000),
  maxZipEntries: z.number().int().positive().max(2048).default(256),
  maxZipUncompressedBytes: z.number().int().positive().max(64 * 1024 * 1024).default(16 * 1024 * 1024),
}).strict()

type WorkerJobSpec = z.infer<typeof workerJobSpecSchema>

interface WorkerOutputPayload {
  readonly ok: boolean
  readonly code: string
  readonly error?: string | undefined
  readonly verifiedKind?: 'pdf' | 'document' | 'table' | 'image' | undefined
  readonly verifiedMimeType?: string | undefined
  readonly rawSha256: string
  readonly rawBytes: number
  readonly parsedText?: string | undefined
  readonly truncated?: boolean | undefined
  readonly tableMeta?: {
    readonly sheetNames: readonly string[]
    readonly rowCount: number
    readonly columnCount: number
  } | undefined
  readonly imageMeta?: {
    readonly width: number
    readonly height: number
  } | undefined
}

interface ZipEntry {
  readonly name: string
  readonly compressionMethod: number
  readonly compressedSize: number
  readonly uncompressedSize: number
  readonly localHeaderOffset: number
}

function isZipBuffer(buf: Buffer): boolean {
  return buf.byteLength >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04
}

function isPdfBuffer(buf: Buffer): boolean {
  const head = buf.subarray(0, Math.min(buf.byteLength, 16)).toString('latin1')
  return head.includes('%PDF-')
}

function detectImageHeader(buf: Buffer): { readonly mimeType: string; readonly width: number; readonly height: number } | undefined {
  // PNG: 8-byte signature + IHDR chunk (width @ 16, height @ 20)
  if (
    buf.byteLength >= 24
    && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
    && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
    && buf.subarray(12, 16).toString('ascii') === 'IHDR'
  ) {
    const width = buf.readUInt32BE(16)
    const height = buf.readUInt32BE(20)
    return { mimeType: 'image/png', width, height }
  }

  // GIF87a / GIF89a
  if (buf.byteLength >= 10) {
    const sig = buf.subarray(0, 6).toString('ascii')
    if (sig === 'GIF87a' || sig === 'GIF89a') {
      return { mimeType: 'image/gif', width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) }
    }
  }

  // WebP: RIFF....WEBP + VP8 / VP8L / VP8X
  if (
    buf.byteLength >= 30
    && buf.subarray(0, 4).toString('ascii') === 'RIFF'
    && buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    const chunk = buf.subarray(12, 16).toString('ascii')
    if (chunk === 'VP8X' && buf.byteLength >= 30) {
      const width = 1 + ((buf[24] ?? 0) | ((buf[25] ?? 0) << 8) | ((buf[26] ?? 0) << 16))
      const height = 1 + ((buf[27] ?? 0) | ((buf[28] ?? 0) << 8) | ((buf[29] ?? 0) << 16))
      return { mimeType: 'image/webp', width, height }
    }
    if (chunk === 'VP8L' && buf.byteLength >= 25 && buf[20] === 0x2f) {
      const bits = buf.readUInt32LE(21)
      const width = (bits & 0x3fff) + 1
      const height = ((bits >> 14) & 0x3fff) + 1
      return { mimeType: 'image/webp', width, height }
    }
    if (chunk === 'VP8 ' && buf.byteLength >= 30 && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
      const width = buf.readUInt16LE(26) & 0x3fff
      const height = buf.readUInt16LE(28) & 0x3fff
      return { mimeType: 'image/webp', width, height }
    }
  }

  // JPEG: FFD8FF then scan SOF0/SOF1/SOF2 markers
  if (buf.byteLength >= 4 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    let offset = 2
    while (offset + 4 <= buf.byteLength) {
      if (buf[offset] !== 0xff) break
      while (offset < buf.byteLength && buf[offset] === 0xff) offset += 1
      if (offset >= buf.byteLength) break
      const marker = buf[offset] ?? 0
      offset += 1
      if (marker === 0xd9 || marker === 0xda) break
      if (offset + 2 > buf.byteLength) break
      const segLen = buf.readUInt16BE(offset)
      if (segLen < 2 || offset + segLen > buf.byteLength) break
      if (
        (marker >= 0xc0 && marker <= 0xc3)
        || (marker >= 0xc5 && marker <= 0xc7)
        || (marker >= 0xc9 && marker <= 0xcb)
        || (marker >= 0xcd && marker <= 0xcf)
      ) {
        if (offset + 7 <= buf.byteLength) {
          const height = buf.readUInt16BE(offset + 3)
          const width = buf.readUInt16BE(offset + 5)
          return { mimeType: 'image/jpeg', width, height }
        }
      }
      offset += segLen
    }
  }

  return undefined
}

function isCleanUtf8Text(buf: Buffer): boolean {
  if (buf.byteLength === 0) return true
  if (isPdfBuffer(buf) || isZipBuffer(buf) || detectImageHeader(buf) !== undefined) return false
  for (let i = 0; i < buf.byteLength; i++) {
    if (buf[i] === 0x00) return false
  }
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buf)
    return true
  } catch {
    return false
  }
}

function parseZipEntries(buf: Buffer, maxEntries: number, maxTotalUncompressed: number): Map<string, ZipEntry> {
  if (!isZipBuffer(buf)) throw new Error('Not a valid ZIP container')
  // Locate End of Central Directory (EOCD) signature 0x06054b50 from the end (max 65557 bytes back).
  const minPos = Math.max(0, buf.byteLength - 65557)
  let eocdOffset = -1
  for (let i = buf.byteLength - 22; i >= minPos; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i
      break
    }
  }
  if (eocdOffset < 0) throw new Error('ZIP central directory footer not found')

  const totalEntries = buf.readUInt16LE(eocdOffset + 10)
  const cdSize = buf.readUInt32LE(eocdOffset + 12)
  const cdOffset = buf.readUInt32LE(eocdOffset + 16)
  if (totalEntries > maxEntries) {
    throw new Error(`ZIP entry count ${totalEntries} exceeds limit ${maxEntries}`)
  }
  if (cdOffset + cdSize > buf.byteLength) {
    throw new Error('ZIP central directory bounds exceed file size')
  }

  const entries = new Map<string, ZipEntry>()
  let cursor = cdOffset
  let totalUncompressed = 0
  for (let i = 0; i < totalEntries; i++) {
    if (cursor + 46 > buf.byteLength || buf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error('Malformed ZIP central directory entry')
    }
    const compressionMethod = buf.readUInt16LE(cursor + 10)
    const compressedSize = buf.readUInt32LE(cursor + 20)
    const uncompressedSize = buf.readUInt32LE(cursor + 24)
    const fileNameLen = buf.readUInt16LE(cursor + 28)
    const extraLen = buf.readUInt16LE(cursor + 30)
    const commentLen = buf.readUInt16LE(cursor + 32)
    const localHeaderOffset = buf.readUInt32LE(cursor + 42)
    const nameEnd = cursor + 46 + fileNameLen
    if (nameEnd > buf.byteLength) throw new Error('Malformed ZIP entry name length')
    const name = buf.subarray(cursor + 46, nameEnd).toString('utf8')
    if (name.startsWith('/') || name.includes('..') || name.includes('\\') || name.includes('\0')) {
      throw new Error(`Unsafe ZIP entry path '${name}'`)
    }
    if (entries.has(name)) {
      throw new Error(`Duplicate ZIP entry path '${name}'`)
    }
    totalUncompressed += uncompressedSize
    if (totalUncompressed > maxTotalUncompressed) {
      throw new Error(`ZIP total uncompressed size exceeds limit ${maxTotalUncompressed}`)
    }
    entries.set(name, { name, compressionMethod, compressedSize, uncompressedSize, localHeaderOffset })
    cursor = nameEnd + extraLen + commentLen
  }
  return entries
}

interface ZipDecompressionBudget {
  remainingBytes: number
}

function readZipEntryBytes(buf: Buffer, entry: ZipEntry, budget: ZipDecompressionBudget): Buffer {
  if (budget.remainingBytes <= 0) {
    throw new Error('ZIP aggregate uncompressed byte limit exceeded')
  }
  const offset = entry.localHeaderOffset
  if (offset + 30 > buf.byteLength || buf.readUInt32LE(offset) !== 0x04034b50) {
    throw new Error(`Malformed ZIP local header for '${entry.name}'`)
  }
  const nameLen = buf.readUInt16LE(offset + 26)
  const extraLen = buf.readUInt16LE(offset + 28)
  const dataStart = offset + 30 + nameLen + extraLen
  const dataEnd = dataStart + entry.compressedSize
  if (dataEnd > buf.byteLength || dataEnd < dataStart) {
    throw new Error(`ZIP entry '${entry.name}' exceeds file bounds`)
  }
  const compressed = buf.subarray(dataStart, dataEnd)
  let inflated: Buffer
  if (entry.compressionMethod === 0) {
    if (compressed.byteLength > budget.remainingBytes) {
      throw new Error(`ZIP entry '${entry.name}' exceeds aggregate uncompressed byte bound`)
    }
    inflated = Buffer.from(compressed)
  } else if (entry.compressionMethod === 8) {
    try {
      inflated = inflateRawSync(compressed, { maxOutputLength: budget.remainingBytes })
    } catch (error) {
      const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : ''
      if (code === 'ERR_BUFFER_TOO_LARGE' || code === 'Z_BUF_ERROR') {
        throw new Error(`ZIP entry '${entry.name}' exceeds aggregate uncompressed byte bound`)
      }
      throw error
    }
  } else {
    throw new Error(`Unsupported ZIP compression method ${entry.compressionMethod} for '${entry.name}'`)
  }
  if (inflated.byteLength > budget.remainingBytes) {
    throw new Error(`ZIP entry '${entry.name}' exceeds aggregate uncompressed byte bound`)
  }
  budget.remainingBytes -= inflated.byteLength
  return inflated
}

function decodeXmlEntities(text: string): string {
  return text
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&')
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#([0-9]+);/g, (_m, dec: string) => String.fromCodePoint(Number.parseInt(dec, 10)))
}

function extractDocxText(buf: Buffer, maxEntries: number, maxUncompressed: number): string {
  const entries = parseZipEntries(buf, maxEntries, maxUncompressed)
  const docEntry = entries.get('word/document.xml')
  if (!docEntry) {
    throw new Error('DOCX archive missing word/document.xml')
  }
  const budget: ZipDecompressionBudget = { remainingBytes: maxUncompressed }
  const xml = readZipEntryBytes(buf, docEntry, budget).toString('utf8')
  const withBreaks = xml
    .replace(/<w:tab\s*\/>/g, '\t')
    .replace(/<w:br\s*\/>/g, '\n')
    .replace(/<\/w:tr>/g, '\n')
    .replace(/<\/w:tc>/g, '\t')
    .replace(/<\/w:p>/g, '\n')
  const stripped = decodeXmlEntities(withBreaks.replace(/<[^>]+>/g, ''))
  return stripped
    .split('\n')
    .map(line => line.replace(/[ \t]+/g, ' ').trim())
    .filter(line => line.length > 0)
    .join('\n')
}

function parseDelimitedRows(text: string, delimiter: ',' | '\t', maxRows: number, maxCols: number): {
  readonly rows: string[][]
  readonly truncated: boolean
} {
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let inQuotes = false
  let truncated = false

  const pushRow = () => {
    if (row.length === 0 && cell === '') return
    row.push(cell.trim())
    if (row.length > maxCols) {
      row = row.slice(0, maxCols)
      truncated = true
    }
    rows.push(row)
    row = []
    cell = ''
  }

  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? ''
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"'
          i += 1
        } else {
          inQuotes = false
        }
      } else {
        cell += ch
      }
      continue
    }
    if (ch === '"') {
      inQuotes = true
      continue
    }
    if (ch === delimiter) {
      if (row.length < maxCols) row.push(cell.trim())
      else truncated = true
      cell = ''
      continue
    }
    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1
      pushRow()
      if (rows.length >= maxRows) {
        truncated = true
        break
      }
      continue
    }
    cell += ch
  }
  if (!truncated && (cell !== '' || row.length > 0)) {
    pushRow()
  }
  return { rows, truncated }
}

function formatMarkdownTable(
  rows: readonly (readonly string[])[],
  maxCols: number,
): { readonly markdown: string; readonly columnCount: number } {
  if (rows.length === 0) return { markdown: '(empty table)', columnCount: 0 }
  const colCount = Math.min(maxCols, Math.max(...rows.map(r => r.length), 1))
  const padRow = (r: readonly string[]) => {
    const cells: string[] = []
    for (let i = 0; i < colCount; i++) {
      cells.push((r[i] ?? '').replaceAll('|', '\\|').replaceAll('\n', ' '))
    }
    return `| ${cells.join(' | ')} |`
  }
  const header = padRow(rows[0] ?? [])
  const separator = `| ${Array.from({ length: colCount }, () => '---').join(' | ')} |`
  const body = rows.slice(1).map(padRow)
  return { markdown: [header, separator, ...body].join('\n'), columnCount: colCount }
}

function columnLettersToIndex(ref: string): number {
  const match = /^([A-Z]+)/i.exec(ref)
  if (!match?.[1]) return -1
  let index = 0
  for (const ch of match[1].toUpperCase()) {
    index = index * 26 + (ch.charCodeAt(0) - 64)
  }
  return index - 1
}

function extractXlsxTables(
  buf: Buffer,
  maxRows: number,
  maxCols: number,
  maxEntries: number,
  maxUncompressed: number,
): {
  readonly text: string
  readonly sheetNames: readonly string[]
  readonly rowCount: number
  readonly columnCount: number
  readonly truncated: boolean
} {
  const entries = parseZipEntries(buf, maxEntries, maxUncompressed)
  const wbEntry = entries.get('xl/workbook.xml')
  if (!wbEntry) throw new Error('XLSX archive missing xl/workbook.xml')
  const budget: ZipDecompressionBudget = { remainingBytes: maxUncompressed }
  const wbXml = readZipEntryBytes(buf, wbEntry, budget).toString('utf8')
  const sheetNames: string[] = []
  for (const match of wbXml.matchAll(/<sheet\b[^>]*\bname="([^"]+)"/g)) {
    if (match[1]) sheetNames.push(decodeXmlEntities(match[1]))
  }

  const sharedStrings: string[] = []
  const maxSharedStrings = Math.max(maxRows * maxCols, 50_000)
  const sstEntry = entries.get('xl/sharedStrings.xml')
  if (sstEntry) {
    const sstXml = readZipEntryBytes(buf, sstEntry, budget).toString('utf8')
    for (const siMatch of sstXml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)) {
      if (sharedStrings.length >= maxSharedStrings) break
      const inner = siMatch[1] ?? ''
      const parts = [...inner.matchAll(/<t(?:\s+[^>]*)?>([\s\S]*?)<\/t>/g)].map(m => decodeXmlEntities(m[1] ?? ''))
      sharedStrings.push(parts.join(''))
    }
  }

  const worksheetEntries = [...entries.values()]
    .filter(e => /^xl\/worksheets\/sheet\d+\.xml$/.test(e.name))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
  if (worksheetEntries.length === 0) {
    throw new Error('XLSX archive has no worksheets under xl/worksheets/')
  }

  const sections: string[] = []
  let totalRows = 0
  let maxColSeen = 0
  let truncated = false

  for (let sIdx = 0; sIdx < worksheetEntries.length; sIdx++) {
    const sheetEntry = worksheetEntries[sIdx]
    if (!sheetEntry) continue
    const sheetTitle = sheetNames[sIdx] ?? `Sheet${sIdx + 1}`
    const sheetXml = readZipEntryBytes(buf, sheetEntry, budget).toString('utf8')
    if (totalRows >= maxRows) {
      truncated = true
      continue
    }
    const rows: string[][] = []
    for (const rowMatch of sheetXml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      if (totalRows + rows.length >= maxRows) {
        truncated = true
        break
      }
      const rowXml = rowMatch[1] ?? ''
      const cells: string[] = []
      let fallbackCol = 0
      for (const cellMatch of rowXml.matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)) {
        const attrs = cellMatch[1] ?? ''
        const inner = cellMatch[2] ?? ''
        const refMatch = /\br="([^"]+)"/.exec(attrs)
        const typeMatch = /\bt="([^"]+)"/.exec(attrs)
        const colIndex = refMatch?.[1] ? columnLettersToIndex(refMatch[1]) : fallbackCol
        fallbackCol = (colIndex >= 0 ? colIndex : fallbackCol) + 1
        if (colIndex < 0 || colIndex >= maxCols) {
          truncated = true
          continue
        }
        let value = ''
        const cellType = typeMatch?.[1]
        if (cellType === 'inlineStr') {
          value = [...inner.matchAll(/<t(?:\s+[^>]*)?>([\s\S]*?)<\/t>/g)].map(m => decodeXmlEntities(m[1] ?? '')).join('')
        } else {
          const vMatch = /<v>([\s\S]*?)<\/v>/.exec(inner)
          const rawVal = vMatch?.[1] ? decodeXmlEntities(vMatch[1]) : ''
          if (cellType === 's') {
            const idx = Number.parseInt(rawVal, 10)
            value = Number.isInteger(idx) && idx >= 0 && idx < sharedStrings.length ? (sharedStrings[idx] ?? '') : ''
          } else {
            value = rawVal
          }
        }
        while (cells.length <= colIndex) cells.push('')
        cells[colIndex] = value.trim()
      }
      if (cells.some(c => c !== '')) rows.push(cells)
    }
    const formatted = formatMarkdownTable(rows, maxCols)
    totalRows += rows.length
    maxColSeen = Math.max(maxColSeen, formatted.columnCount)
    sections.push(`### ${sheetTitle}\n${formatted.markdown}`)
  }

  return {
    text: sections.join('\n\n'),
    sheetNames: sheetNames.length > 0 ? sheetNames : worksheetEntries.map((_, i) => `Sheet${i + 1}`),
    rowCount: totalRows,
    columnCount: maxColSeen,
    truncated,
  }
}

function unescapePdfLiteral(raw: string): string {
  let out = ''
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i] ?? ''
    if (ch !== '\\') {
      out += ch
      continue
    }
    const next = raw[++i]
    if (next === undefined) break
    switch (next) {
      case 'n': out += '\n'; break
      case 'r': out += '\r'; break
      case 't': out += '\t'; break
      case 'b': out += '\b'; break
      case 'f': out += '\f'; break
      case '(': out += '('; break
      case ')': out += ')'; break
      case '\\': out += '\\'; break
      case '\r':
        if (raw[i + 1] === '\n') i += 1
        break
      case '\n':
        break
      default: {
        if (next >= '0' && next <= '7') {
          let oct = next
          for (let k = 0; k < 2; k++) {
            const d = raw[i + 1]
            if (d !== undefined && d >= '0' && d <= '7') {
              oct += d
              i += 1
            } else break
          }
          out += String.fromCharCode(Number.parseInt(oct, 8))
        } else {
          out += next
        }
      }
    }
  }
  return out
}

function decodePdfHexString(hex: string): string {
  const clean = hex.replace(/\s+/g, '')
  if (clean.length === 0) return ''
  const padded = clean.length % 2 === 1 ? `${clean}0` : clean
  const bytes = Buffer.from(padded, 'hex')
  if (bytes.byteLength >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    let out = ''
    for (let i = 2; i + 1 < bytes.byteLength; i += 2) {
      out += String.fromCharCode(((bytes[i] ?? 0) << 8) | (bytes[i + 1] ?? 0))
    }
    return out
  }
  return bytes.toString('latin1')
}

function extractTextFromPdfStream(content: string): string[] {
  const lines: string[] = []
  let i = 0
  let inText = false
  let currentLine = ''

  const flushLine = () => {
    const trimmed = currentLine.replace(/[ \t]+/g, ' ').trim()
    if (trimmed.length > 0) lines.push(trimmed)
    currentLine = ''
  }

  while (i < content.length) {
    // Check BT / ET / T* / Td / TD markers outside strings
    if (content[i] === '(') {
      let depth = 1
      let raw = ''
      i += 1
      while (i < content.length && depth > 0) {
        const ch = content[i] ?? ''
        if (ch === '\\') {
          raw += ch + (content[i + 1] ?? '')
          i += 2
          continue
        }
        if (ch === '(') depth += 1
        else if (ch === ')') {
          depth -= 1
          if (depth === 0) {
            i += 1
            break
          }
        }
        raw += ch
        i += 1
      }
      if (inText) currentLine += unescapePdfLiteral(raw)
      continue
    }
    if (content[i] === '<' && content[i + 1] !== '<') {
      const end = content.indexOf('>', i + 1)
      if (end > i) {
        const hex = content.slice(i + 1, end)
        if (inText && /^[0-9a-fA-F\s]+$/.test(hex)) {
          currentLine += decodePdfHexString(hex)
        }
        i = end + 1
        continue
      }
    }
    if (!inText && content.startsWith('BT', i) && (i === 0 || /\s/.test(content[i - 1] ?? '')) && /\s/.test(content[i + 2] ?? ' ')) {
      inText = true
      i += 2
      continue
    }
    if (inText && content.startsWith('ET', i) && (i === 0 || /\s/.test(content[i - 1] ?? '')) && /\s/.test(content[i + 2] ?? ' ')) {
      flushLine()
      inText = false
      i += 2
      continue
    }
    if (inText && (content.startsWith('T*', i) || content.startsWith('Td', i) || content.startsWith('TD', i))
      && (i === 0 || /\s/.test(content[i - 1] ?? '')) && /\s/.test(content[i + 2] ?? ' ')) {
      if (currentLine.trim().length > 0) flushLine()
      i += 2
      continue
    }
    i += 1
  }
  flushLine()
  return lines
}

function extractPdfText(buf: Buffer, maxDecompressedBytes: number): string {
  if (!isPdfBuffer(buf)) throw new Error('Invalid PDF header')
  const latin1 = buf.toString('latin1')
  const extracted: string[] = []
  let searchPos = 0
  let totalDecompressed = 0
  let streamCount = 0
  const maxPdfStreams = 256

  while (searchPos < latin1.length) {
    const streamIdx = latin1.indexOf('stream', searchPos)
    if (streamIdx < 0) break
    streamCount += 1
    if (streamCount > maxPdfStreams) {
      throw new Error(`PDF stream count exceeds limit (${maxPdfStreams})`)
    }
    // Look back up to 512 bytes for dictionary specifying FlateDecode
    const dictWindow = latin1.slice(Math.max(0, streamIdx - 512), streamIdx)
    const isFlate = /\/FlateDecode\b/.test(dictWindow)
    let dataStart = streamIdx + 6
    if (latin1[dataStart] === '\r' && latin1[dataStart + 1] === '\n') dataStart += 2
    else if (latin1[dataStart] === '\n' || latin1[dataStart] === '\r') dataStart += 1
    const endIdx = latin1.indexOf('endstream', dataStart)
    if (endIdx < 0) break
    let dataEnd = endIdx
    while (dataEnd > dataStart && (latin1[dataEnd - 1] === '\n' || latin1[dataEnd - 1] === '\r')) {
      dataEnd -= 1
    }
    const rawSlice = buf.subarray(dataStart, dataEnd)
    let streamText = ''
    if (isFlate) {
      const remaining = maxDecompressedBytes - totalDecompressed
      if (remaining <= 0) {
        throw new Error(`PDF aggregate decompressed size exceeds limit (${maxDecompressedBytes} bytes)`)
      }
      try {
        const inflated = inflateSync(rawSlice, { maxOutputLength: remaining })
        totalDecompressed += inflated.byteLength
        streamText = inflated.toString('latin1')
      } catch (firstErr) {
        const firstCode = typeof firstErr === 'object' && firstErr !== null && 'code' in firstErr ? String(firstErr.code) : ''
        if (firstCode === 'ERR_BUFFER_TOO_LARGE' || firstCode === 'Z_BUF_ERROR') {
          throw new Error(`PDF aggregate decompressed size exceeds limit (${maxDecompressedBytes} bytes)`)
        }
        try {
          const inflated = inflateRawSync(rawSlice, { maxOutputLength: remaining })
          totalDecompressed += inflated.byteLength
          streamText = inflated.toString('latin1')
        } catch (secondErr) {
          const secondCode = typeof secondErr === 'object' && secondErr !== null && 'code' in secondErr ? String(secondErr.code) : ''
          if (secondCode === 'ERR_BUFFER_TOO_LARGE' || secondCode === 'Z_BUF_ERROR') {
            throw new Error(`PDF aggregate decompressed size exceeds limit (${maxDecompressedBytes} bytes)`)
          }
          // Non-text or unsupported filter stream; ignore safely.
        }
      }
    } else {
      if (totalDecompressed + rawSlice.byteLength > maxDecompressedBytes) {
        throw new Error(`PDF aggregate stream size exceeds limit (${maxDecompressedBytes} bytes)`)
      }
      totalDecompressed += rawSlice.byteLength
      streamText = rawSlice.toString('latin1')
    }
    if (streamText.includes('BT')) {
      extracted.push(...extractTextFromPdfStream(streamText))
    }
    searchPos = endIdx + 9
  }

  // Fallback for minimalist PDFs with direct text blocks outside stream markers
  if (extracted.length === 0 && latin1.includes('BT')) {
    extracted.push(...extractTextFromPdfStream(latin1))
  }
  return extracted.join('\n').trim()
}

function clampText(text: string, maxChars: number): { readonly text: string; readonly truncated: boolean } {
  const normalized = text.normalize('NFKC').replace(/\r\n/g, '\n')
  if (normalized.length <= maxChars) return { text: normalized, truncated: false }
  return { text: `${normalized.slice(0, maxChars - 1)}…`, truncated: true }
}

function fileExtensionLower(fileName: string): string {
  const dot = fileName.lastIndexOf('.')
  return dot >= 0 ? fileName.slice(dot + 1).toLowerCase() : ''
}

function parseAttachmentBuffer(spec: WorkerJobSpec, raw: Buffer): WorkerOutputPayload {
  const rawSha256 = createHash('sha256').update(raw).digest('hex')
  const rawBytes = raw.byteLength
  const ext = fileExtensionLower(spec.fileName)

  if (spec.declaredKind === 'pdf') {
    if (!isPdfBuffer(raw)) {
      return {
        ok: false,
        code: 'TYPE_MISMATCH',
        error: 'Declared PDF attachment failed actual PDF magic-header validation',
        rawSha256,
        rawBytes,
      }
    }
    try {
      const extracted = extractPdfText(raw, spec.maxZipUncompressedBytes)
      const clamped = clampText(extracted, spec.maxParsedTextChars)
      return {
        ok: true,
        code: 'OK',
        verifiedKind: 'pdf',
        verifiedMimeType: 'application/pdf',
        rawSha256,
        rawBytes,
        parsedText: clamped.text,
        truncated: clamped.truncated,
      }
    } catch (error) {
      return {
        ok: false,
        code: 'PARSE_FAILED',
        error: error instanceof Error ? error.message : String(error),
        rawSha256,
        rawBytes,
      }
    }
  }

  if (spec.declaredKind === 'image') {
    const img = detectImageHeader(raw)
    if (!img) {
      return {
        ok: false,
        code: 'TYPE_MISMATCH',
        error: 'Declared image attachment failed actual image header validation',
        rawSha256,
        rawBytes,
      }
    }
    if (img.width <= 0 || img.height <= 0 || img.width * img.height > spec.maxImagePixels) {
      return {
        ok: false,
        code: 'IMAGE_DIMENSIONS_INVALID',
        error: `Image dimensions ${img.width}x${img.height} exceed allowed pixel budget`,
        rawSha256,
        rawBytes,
      }
    }
    return {
      ok: true,
      code: 'OK',
      verifiedKind: 'image',
      verifiedMimeType: img.mimeType,
      rawSha256,
      rawBytes,
      imageMeta: { width: img.width, height: img.height },
    }
  }

  if (spec.declaredKind === 'document') {
    if (ext === 'docx' || spec.declaredMimeType.includes('wordprocessingml')) {
      if (!isZipBuffer(raw)) {
        return {
          ok: false,
          code: 'TYPE_MISMATCH',
          error: 'Declared DOCX attachment is not a valid ZIP OpenXML container',
          rawSha256,
          rawBytes,
        }
      }
      try {
        const extracted = extractDocxText(raw, spec.maxZipEntries, spec.maxZipUncompressedBytes)
        const clamped = clampText(extracted, spec.maxParsedTextChars)
        return {
          ok: true,
          code: 'OK',
          verifiedKind: 'document',
          verifiedMimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          rawSha256,
          rawBytes,
          parsedText: clamped.text,
          truncated: clamped.truncated,
        }
      } catch (error) {
        return {
          ok: false,
          code: 'TYPE_MISMATCH',
          error: error instanceof Error ? error.message : String(error),
          rawSha256,
          rawBytes,
        }
      }
    }
    if (!isCleanUtf8Text(raw)) {
      return {
        ok: false,
        code: 'TYPE_MISMATCH',
        error: 'Declared text/markdown document failed UTF-8 plain-text validation',
        rawSha256,
        rawBytes,
      }
    }
    const clamped = clampText(raw.toString('utf8'), spec.maxParsedTextChars)
    return {
      ok: true,
      code: 'OK',
      verifiedKind: 'document',
      verifiedMimeType: ext === 'md' || spec.declaredMimeType === 'text/markdown' ? 'text/markdown' : 'text/plain',
      rawSha256,
      rawBytes,
      parsedText: clamped.text,
      truncated: clamped.truncated,
    }
  }

  // Table: xlsx or csv/tsv
  if (ext === 'xlsx' || spec.declaredMimeType.includes('spreadsheetml')) {
    if (!isZipBuffer(raw)) {
      return {
        ok: false,
        code: 'TYPE_MISMATCH',
        error: 'Declared XLSX attachment is not a valid ZIP OpenXML container',
        rawSha256,
        rawBytes,
      }
    }
    try {
      const parsed = extractXlsxTables(
        raw,
        spec.maxTableRows,
        spec.maxTableCols,
        spec.maxZipEntries,
        spec.maxZipUncompressedBytes,
      )
      const clamped = clampText(parsed.text, spec.maxParsedTextChars)
      return {
        ok: true,
        code: 'OK',
        verifiedKind: 'table',
        verifiedMimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        rawSha256,
        rawBytes,
        parsedText: clamped.text,
        truncated: parsed.truncated || clamped.truncated,
        tableMeta: {
          sheetNames: parsed.sheetNames,
          rowCount: parsed.rowCount,
          columnCount: parsed.columnCount,
        },
      }
    } catch (error) {
      return {
        ok: false,
        code: 'TYPE_MISMATCH',
        error: error instanceof Error ? error.message : String(error),
        rawSha256,
        rawBytes,
      }
    }
  }

  if (!isCleanUtf8Text(raw)) {
    return {
      ok: false,
      code: 'TYPE_MISMATCH',
      error: 'Declared CSV/TSV attachment failed UTF-8 text validation',
      rawSha256,
      rawBytes,
    }
  }
  const delimiter: ',' | '\t' = ext === 'tsv' || spec.declaredMimeType === 'text/tab-separated-values' ? '\t' : ','
  const parsedRows = parseDelimitedRows(raw.toString('utf8'), delimiter, spec.maxTableRows, spec.maxTableCols)
  const formatted = formatMarkdownTable(parsedRows.rows, spec.maxTableCols)
  const clamped = clampText(formatted.markdown, spec.maxParsedTextChars)
  return {
    ok: true,
    code: 'OK',
    verifiedKind: 'table',
    verifiedMimeType: delimiter === '\t' ? 'text/tab-separated-values' : 'text/csv',
    rawSha256,
    rawBytes,
    parsedText: clamped.text,
    truncated: parsedRows.truncated || clamped.truncated,
    tableMeta: {
      sheetNames: ['Sheet1'],
      rowCount: parsedRows.rows.length,
      columnCount: formatted.columnCount,
    },
  }
}

async function run(): Promise<void> {
  const specArg = process.argv[2]
  if (!specArg) throw new Error('Missing worker spec file argument')
  const specText = await readFile(resolve(specArg), 'utf8')
  const spec = workerJobSpecSchema.parse(JSON.parse(specText))

  const info = await lstat(spec.inputPath)
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new Error('Input attachment path must be a regular non-symlink file')
  }
  if (info.size > spec.maxRawBytes) {
    throw new Error(`Input attachment size ${info.size} exceeds maxRawBytes ${spec.maxRawBytes}`)
  }

  const raw = await readFile(spec.inputPath)
  if (raw.byteLength > spec.maxRawBytes) {
    throw new Error(`Input attachment bytes ${raw.byteLength} exceed maxRawBytes ${spec.maxRawBytes}`)
  }

  const payload = parseAttachmentBuffer(spec, raw)
  const serialized = `${JSON.stringify(payload)}\n`
  const handle = await open(spec.outputPath, 'wx', 0o600)
  try {
    await handle.writeFile(serialized, 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
  const outSha256 = createHash('sha256').update(serialized, 'utf8').digest('hex')
  process.stdout.write(`${JSON.stringify({
    protocol: 'im-attachment-parse-v1',
    jobId: spec.jobId,
    outputPath: spec.outputPath,
    outputSha256: outSha256,
    ok: payload.ok,
    code: payload.code,
  })}\n`)
}

run().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error)
  process.stderr.write(`attachment-parser-worker error: ${message}\n`)
  process.exit(1)
})
