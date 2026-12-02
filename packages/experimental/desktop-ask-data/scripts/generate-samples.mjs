import { unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import ExcelJS from 'exceljs'
import { unzipSync, zipSync } from 'fflate'

const dir = dirname(fileURLToPath(import.meta.url))
const samples = join(dir, '..', 'samples')
const csvPath = join(samples, 'sample-sales.csv')
const xlsxPath = join(samples, 'sample-sales.xlsx')
const sqlitePath = join(samples, 'sample-sales.sqlite')

const header = ['日期', '渠道', '商品', '数量', '金额']
const data = Array.from({ length: 20 }, (_, index) => {
  const day = String(index + 1).padStart(2, '0')
  const quantity = index % 5 + 1
  const product = ['样品 A', '样品 B', '样品 C'][index % 3]
  const channel = index % 2 === 0 ? '线上' : '门店'
  const amount = quantity * (index % 3 + 1) * 10
  return [`2000-01-${day}`, channel, product, String(quantity), String(amount)]
})
const csv = [header, ...data].map(row => row.join(','))
await writeFile(csvPath, csv.join('\n') + '\n')
await writeFile(join(samples, 'ask-data-template.csv'), csv.slice(0, 3).join('\n') + '\n')

const wb = new ExcelJS.Workbook()
wb.creator = wb.lastModifiedBy = 'Octopus Demo'
wb.created = wb.modified = new Date('2000-01-01T00:00:00Z')
const sheet = wb.addWorksheet('销售明细')
sheet.addRow(header)
for (const row of data) sheet.addRow(row)
// Strip build-machine ZIP timestamps from the distributed workbook.
const entries = unzipSync(new Uint8Array(await wb.xlsx.writeBuffer()))
await writeFile(xlsxPath, zipSync(entries, { mtime: new Date(2000, 0, 1) }))

try {
  await unlink(sqlitePath)
} catch (error) {
  // First generation has no sqlite yet; later runs replace it.
  if (error instanceof Error && 'code' in error && error.code !== 'ENOENT') throw error
}

const sql = [
  'PRAGMA journal_mode=DELETE;',
  'CREATE TABLE "销售明细" ("日期" TEXT, "渠道" TEXT, "商品" TEXT, "数量" TEXT, "金额" TEXT);',
  ...data.map(row => `INSERT INTO "销售明细" VALUES (${row.map(v => `'${v.replaceAll("'", "''")}'`).join(', ')});`),
].join('\n')

await new Promise((resolve, reject) => {
  const child = spawn('sqlite3', [sqlitePath], { stdio: ['pipe', 'inherit', 'inherit'] })
  child.on('error', reject)
  child.on('close', code => (code === 0 ? resolve() : reject(new Error(`sqlite3 ${code}`))))
  child.stdin.end(`${sql}\n`)
})

console.log('wrote', xlsxPath, 'and', sqlitePath)
