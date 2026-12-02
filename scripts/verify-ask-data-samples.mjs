/** Pin the four reviewed synthetic files, including hidden workbook and database contents. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const samples = process.argv[2]
const approved = {
  'ask-data-template.csv': '369cd7e5add6cefe0ef9cbc708feae5303dea6c7bab3188e1155eea641860971',
  'sample-sales.csv': 'f77d2c85e8bd9833fe475f62a611d2a16731df6576f7577f0643968652148cb2',
  'sample-sales.sqlite': 'dfafa4c9c69bdad03ed6a7205edfd54d740b8ef4d7d9c907cbf7a955115e48c6',
  'sample-sales.xlsx': 'c29830ee4c6a1bdc2cd441440343d0cd7c391370510d234a1d7f9e13b8e56321',
}
const entries = readdirSync(samples, { withFileTypes: true })
assert.deepEqual(entries.map(entry => entry.name).sort(), Object.keys(approved))
for (const entry of entries) {
  assert(entry.isFile(), 'Expected a regular sample file')
  const digest = createHash('sha256').update(readFileSync(join(samples, entry.name))).digest('hex')
  assert.equal(digest, approved[entry.name], `Unreviewed Ask Data sample: ${entry.name}`)
}
