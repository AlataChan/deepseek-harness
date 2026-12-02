/**
 * Unit tests for `scripts/verify-desktop-cua-hygiene.mjs`, proving that `cua-perception`,
 * OmniParser, `cua_driver_node_runtime.node`, `ego-lite`, GPL/AGPL-3.0 manifests, and
 * > 15 MB compressed installer deltas fail closed.
 */
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  MAX_CUA_INSTALLER_DELTA_BYTES,
  scanDesktopCuaHygiene,
  verifyInstallerSizeDelta,
} from './verify-desktop-cua-hygiene.mjs'

const tempDirs: string[] = []

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

describe('verify-desktop-cua-hygiene', () => {
  it.each([
    ['AGPL-3.0-only AND (MIT OR Apache-2.0)', 1],
    ['(MIT OR Apache-2.0) AND GPL-3.0-only', 1],
    ['MIT OR (AGPL-3.0-only AND BSD-3-Clause)', 0],
    ['(MIT OR AGPL-3.0-only', 1],
  ])('checks all obligations for %s', async (license, expectedViolations) => {
    const dir = await mkdtemp(join(tmpdir(), 'cua-spdx-'))
    tempDirs.push(dir)
    const pkg = join(dir, 'profile-plugins', 'sample')
    await mkdir(pkg, { recursive: true })
    await writeFile(join(pkg, 'package.json'), JSON.stringify({ name: 'sample', license }))
    expect(scanDesktopCuaHygiene(dir).violations).toHaveLength(Number(expectedViolations))
  })

  it('passes a clean desktop resources tree and allows dual MIT OR GPL-3.0 SPDX expressions', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cua-hygiene-ok-'))
    tempDirs.push(dir)
    const pluginDir = join(dir, 'profile-plugins/@deepseek-ai/dsh-experimental-desktop-operation')
    await mkdir(pluginDir, { recursive: true })
    await writeFile(
      join(pluginDir, 'package.json'),
      JSON.stringify({ name: '@deepseek-ai/dsh-experimental-desktop-operation', license: 'MIT' }),
    )
    const dualDir = join(dir, 'harness/node_modules/dual-pkg')
    await mkdir(dualDir, { recursive: true })
    await writeFile(
      join(dualDir, 'package.json'),
      JSON.stringify({ name: 'dual-pkg', license: '(MIT OR GPL-3.0-only)' }),
    )

    const report = scanDesktopCuaHygiene(dir)
    expect(report.violations).toEqual([])
    expect(report.scannedManifests).toBe(2)
  })

  it('fails closed on cua-perception, omniparser, MPL node runtime, ego-lite, and AGPL-3.0 manifests', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cua-hygiene-bad-'))
    tempDirs.push(dir)
    await mkdir(join(dir, 'profile-plugins/cua-perception'), { recursive: true })
    await writeFile(
      join(dir, 'profile-plugins/cua-perception/package.json'),
      JSON.stringify({ name: 'cua-perception', license: 'AGPL-3.0-only' }),
    )
    await mkdir(join(dir, 'profile-plugins/@deepseek-ai/dsh-experimental-desktop-operation/native'), {
      recursive: true,
    })
    await writeFile(
      join(
        dir,
        'profile-plugins/@deepseek-ai/dsh-experimental-desktop-operation/native/cua_driver_node_runtime.node',
      ),
      'addon',
    )
    await writeFile(
      join(dir, 'profile-plugins/@deepseek-ai/dsh-experimental-desktop-operation/native/cua-driver-uia.exe'),
      'uia',
    )
    await mkdir(join(dir, 'harness/node_modules/omniparser-weights'), { recursive: true })
    await writeFile(join(dir, 'harness/node_modules/omniparser-weights/model.onnx'), 'weights')
    await mkdir(join(dir, 'harness/node_modules/bad-dep'), { recursive: true })
    await writeFile(
      join(dir, 'harness/node_modules/bad-dep/package.json'),
      JSON.stringify({
        name: 'bad-dep',
        license: 'MIT',
        dependencies: { '@trycua/cua-driver': '0.28.0', 'ego-lite': '1.0.0' },
      }),
    )

    const report = scanDesktopCuaHygiene(dir)
    expect(report.violations).toEqual(
      expect.arrayContaining([
        expect.stringContaining('[cua-perception]'),
        expect.stringContaining('[copyleft-license]'),
        expect.stringContaining('[mpl-cua-node-runtime]'),
        expect.stringContaining('[cua-uia-sidecar]'),
        expect.stringContaining('[omniparser]'),
        expect.stringContaining('[forbidden-dependency]'),
      ]),
    )
  })

  it('enforces the 15 MB compressed installer size delta budget', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cua-size-spec-'))
    tempDirs.push(dir)
    const installer = join(dir, 'octopus.dmg')
    await writeFile(installer, Buffer.alloc(1_024))

    expect(MAX_CUA_INSTALLER_DELTA_BYTES).toBe(15_000_000)
    expect(verifyInstallerSizeDelta(installer, 500, 1_000)).toEqual({
      installerBytes: 1_024,
      baselineBytes: 500,
      deltaBytes: 524,
      ok: true,
    })
    expect(verifyInstallerSizeDelta(installer, 500, 400).ok).toBe(false)
  })
})
