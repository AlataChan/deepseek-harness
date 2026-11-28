import { fileURLToPath } from 'node:url'
import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: {
    index: 'lib/types/index.js',
    tools: 'lib/types/tools.js',
    server: 'lib/types/server.js',
  },
  outDir: 'lib',
  format: ['esm'],
  platform: 'node',
  target: 'es2024',
  fixedExtension: false,
  dts: false,
  clean: false,
  outputOptions: { chunkFileNames: 'shared-[hash].js' },
  inputOptions: {},
  alias: {
    '../dependency-lock.json': fileURLToPath(new URL('./dependency-lock.json', import.meta.url)),
  },
})
