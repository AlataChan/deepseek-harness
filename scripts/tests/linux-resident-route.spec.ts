import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { reconcileResidentRoute } from '../linux-release/release-lib.mjs'

it('reconciles the optional ingress route on install, upgrade and rollback', async () => {
  const root = await mkdtemp(join(tmpdir(), 'octopus-resident-route-'))
  const dir = join(root, 'resident.service.d')
  const override = join(dir, '30-octopus-standalone.conf')
  const disabled = 'LoadState=loaded\nActiveState=inactive\nUnitFileState=disabled\nDropInPaths=\n'
  const reconcile = (state: string) => reconcileResidentRoute(dir, root, 'qa', state)
  try {
    const undo = await reconcile(disabled)
    expect(await readFile(override, 'utf8')).toBe('[Service]\nUnsetEnvironment=DSH_IM_ROUTE_IPC_SOCKET=/run/dsh-im-routes/qa/route.sock\n')
    expect(await reconcile(disabled)).toBeUndefined()
    await undo?.()
    await expect(readFile(override)).rejects.toMatchObject({ code: 'ENOENT' })
    for (const state of [disabled.replace('disabled', 'enabled'), disabled.replace('inactive', 'active'),
      disabled.replace('DropInPaths=', 'DropInPaths=/etc/custom.conf')]) {
      expect(await reconcile(state)).toBeUndefined()
    }
    await reconcile(disabled)
    await writeFile(join(root, 'ingress.env'), '')
    const restore = await reconcile(disabled)
    await expect(readFile(override)).rejects.toMatchObject({ code: 'ENOENT' })
    await restore?.()
    expect(await readFile(override, 'utf8')).toContain('UnsetEnvironment=')
    await writeFile(override, '[Service]\nEnvironment=CUSTOM=1\n')
    await expect(reconcile(disabled)).rejects.toMatchObject({ code: 'CONFIG_CONFLICT' })
    expect(await readFile(override, 'utf8')).toContain('CUSTOM=1')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
