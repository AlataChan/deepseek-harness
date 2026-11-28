#!/usr/bin/env node
/** Deterministic agent-browser 0.43.0 CLI fixture for keyless session snapshots. */
import { writeFileSync } from 'node:fs'

const args = process.argv.slice(2)
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWNgZGIGAAAOAAeCcsnOAAAAAElFTkSuQmCC',
  'base64',
)

if (args.includes('open')) {
  process.stdout.write(JSON.stringify({ success: true, data: { url: 'https://www.lwpa.org.cn/', title: 'LWPA Home' } }) + '\n')
} else if (args.includes('tab') && args.includes('new')) {
  process.stdout.write(JSON.stringify({ success: true, data: { url: 'https://www.lwpa.org.cn/article.html', title: 'LWPA Article' } }) + '\n')
} else if (args.includes('tab') && args.includes('list')) {
  process.stdout.write('[t1] LWPA Home - https://www.lwpa.org.cn/\n[t2] LWPA Article - https://www.lwpa.org.cn/article.html\n')
} else if (args.includes('session') && args.includes('info')) {
  process.stdout.write(JSON.stringify({ success: true, data: {} }) + '\n')
} else if (args.includes('network') && args.includes('route')) {
  process.stdout.write(JSON.stringify({ success: true, data: {} }) + '\n')
} else if (args.includes('snapshot')) {
  process.stdout.write(JSON.stringify({
    success: true,
    data: {
      origin: 'https://www.lwpa.org.cn/',
      snapshot: '- heading "LWPA Home" [level=1]\n- link "Latest Notice" [ref=e1]',
    },
  }) + '\n')
} else if (args.includes('get') && args.includes('attr')) {
  process.stdout.write(JSON.stringify({
    success: true,
    data: { origin: 'https://www.lwpa.org.cn/', value: '/article.html' },
  }) + '\n')
} else if (args.includes('get') && args.includes('text')) {
  process.stdout.write(JSON.stringify({ success: true, data: { text: 'LWPA Article Body' } }) + '\n')
} else if (args.includes('get') && args.includes('url')) {
  process.stdout.write(JSON.stringify({ success: true, data: { url: 'https://www.lwpa.org.cn/article.html' } }) + '\n')
} else if (args.includes('screenshot')) {
  const outPath = args[args.length - 2]
  writeFileSync(outPath, png)
  process.stdout.write(JSON.stringify({ success: true, data: { path: outPath } }) + '\n')
} else if (args.includes('close')) {
  process.stdout.write(JSON.stringify({ success: true, data: {} }) + '\n')
} else {
  process.stderr.write(`Unexpected CLI args: ${JSON.stringify(args)}\n`)
  process.exit(1)
}
