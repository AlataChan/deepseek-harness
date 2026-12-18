import { clientBundle } from '../../client/tsdown.client.ts'

export default clientBundle(
  '@deepseek-ai/dsh-experimental-desktop-project-workspace',
  ['lib/types/index.js'],
  { hostPhase: true },
)
