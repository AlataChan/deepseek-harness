/** Copy new bytes from one file to stdout. A shrink restarts at the beginning. */
import { closeSync, openSync, readSync, statSync } from 'node:fs'

const path = process.argv[2]
if (typeof path !== 'string' || path.length === 0) throw new Error('follow requires a file')
let offset = 0
setInterval(() => {
  let size = 0
  try { size = statSync(path).size }
  catch { return }
  if (size < offset) offset = 0
  if (size === offset) return
  const file = openSync(path, 'r')
  try {
    const bytes = Buffer.alloc(size - offset)
    readSync(file, bytes, 0, bytes.length, offset)
    offset = size
    process.stdout.write(bytes)
  } finally { closeSync(file) }
}, 50)
