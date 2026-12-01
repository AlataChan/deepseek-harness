import { fileURLToPath } from 'node:url'
import tsconfigPaths from 'vite-tsconfig-paths'
import { defineConfig } from 'vitest/config'
import { standardDecoratorPlugin, vitestExecArgv } from '../../../vitest.shared.ts'

const PACKAGE_ROOT = fileURLToPath(new URL('.', import.meta.url))
const REPO_TSCONFIG = fileURLToPath(new URL('../../../tsconfig.base.json', import.meta.url))

export default defineConfig({
  plugins: [tsconfigPaths({ projects: [REPO_TSCONFIG] }), standardDecoratorPlugin()],
  test: {
    root: PACKAGE_ROOT,
    execArgv: vitestExecArgv,
    include: ['tests/stage0-cua-qualification.qual.ts'],
    testTimeout: 120_000,
    hookTimeout: 30_000,
    fileParallelism: false,
  },
})
