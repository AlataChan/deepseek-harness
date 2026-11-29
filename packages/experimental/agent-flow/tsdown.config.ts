import { defineConfig } from 'tsdown'

/** Build agent-flow library and Cordis plugin entry without shared runtime chunks. */
export default defineConfig(['index', 'plugin'].map(entry => ({
  entry: { [entry]: `lib/types/${entry}.js` },
  outDir: 'lib',
  format: ['esm' as const],
  platform: 'node' as const,
  target: 'es2024',
  fixedExtension: false,
  outputOptions: { codeSplitting: false },
  dts: false,
  clean: false,
})))
