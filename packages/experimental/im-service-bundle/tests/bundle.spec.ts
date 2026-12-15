/** Declarative bundle and copied deployment profiles stay resolvable and isolated. */
import { readFileSync } from 'node:fs'
import { load } from 'js-yaml'
import { entryListSchema } from '@deepseek-ai/cordis-plugin-include'
import { expect, it } from 'vitest'
import { z } from 'zod'

const root = new URL('../', import.meta.url)
const manifestSchema = z.object({ name: z.string(), version: z.string(), dependencies: z.record(z.string(), z.string()),
  dsh: z.object({ bundle: z.object({ patch: z.string() }) }) })
const manifest = manifestSchema.parse(JSON.parse(readFileSync(new URL('package.json', root), 'utf8')))
const patchSchema = z.array(z.object({ id: z.string().optional(), disabled: z.boolean().optional(),
  insert: z.array(z.object({ id: z.string(), name: z.string(), inject: z.array(z.string()).optional(),
    config: z.record(z.string(), z.unknown()).optional() })).optional() }))

it('mounts the explicit Phase C tenant runtime, scheduler, standing team, and ask-user plugins over the base bundle', () => {
  const patch = patchSchema.parse(load(readFileSync(new URL(manifest.dsh.bundle.patch, root), 'utf8'), { schema: entryListSchema }))
  expect(patch.find(entry => entry.id === 'hmr')?.disabled).toBe(true)
  for (const disabledId of ['tool-subagent-control', 'tool-subagent-list-agents', 'tool-subagent', 'tool-subagent-fork']) {
    expect(patch.find(entry => entry.id === disabledId)?.disabled).toBe(true)
  }
  const entries = patch.flatMap(entry => entry.insert ?? [])
  expect(entries.map(entry => entry.id)).toEqual(['schedule', 'agent-team', 'tool-agent-team', 'tool-ask-user', 'im-runtime'])
  const teamTools = entries.find(entry => entry.id === 'tool-agent-team')
  expect(teamTools?.config).toMatchObject({ freshProvider: 'spawn', forkProvider: 'fork', requirePolicyApproval: true })
  const runtimeEntry = entries.find(entry => entry.id === 'im-runtime')
  expect(runtimeEntry?.name).toBe('@deepseek-ai/dsh-experimental-im-feishu/runtime')
  expect(runtimeEntry?.inject).toEqual(['agents', 'sessions', 'sessionPersistence', 'storage', 'schedule', 'agentTeams'])
  expect(manifest.dependencies['@deepseek-ai/dsh-experimental-im-feishu']).toBe('workspace:*')
  expect(manifest.dependencies['@deepseek-ai/dsh-schedule']).toBe('workspace:*')
  expect(manifest.dependencies['@deepseek-ai/dsh-experimental-agent-team']).toBe('workspace:*')
  expect(manifest.dependencies['@deepseek-ai/dsh-experimental-tool-agent-team']).toBe('workspace:*')
})

it.each(['tenant-a', 'tenant-b', 'tenant-a-resident', 'ingress'])('declares installed dependencies for the %s example profile', (name) => {
  const profileRoot = new URL(`../../im-feishu/examples/profiles/${name}/`, import.meta.url)
  const profile = z.object({ private: z.literal(true), dependencies: z.record(z.string(), z.string()),
    dsh: z.object({ profile: z.object({ bundles: z.array(z.string()) }) }) })
    .parse(JSON.parse(readFileSync(new URL('package.json', profileRoot), 'utf8')))
  for (const version of Object.values(profile.dependencies)) expect(version).toBe(manifest.version)
  if (name === 'ingress') {
    expect(profile.dsh.profile.bundles).toEqual([])
    const entries = patchSchema.parse(load(readFileSync(new URL('cordis.patch.yml', profileRoot), 'utf8'), { schema: entryListSchema }))
      .flatMap(entry => entry.insert ?? [])
    expect(entries.map(entry => entry.id)).toEqual(['storage', 'im-ingress'])
    for (const entry of entries) {
      const dependency = entry.name.split('/').slice(0, 2).join('/')
      expect(profile.dependencies[dependency]).toBe(manifest.version)
    }
  } else {
    expect(profile.dsh.profile.bundles).toEqual(['@deepseek-ai/dsh-base', manifest.name])
    for (const bundle of profile.dsh.profile.bundles) expect(profile.dependencies[bundle]).toBe(manifest.version)
  }
})

it('selects a resident runtime only from explicit deployment settings', () => {
  const bundle = readFileSync(new URL('cordis.patch.yml', root), 'utf8')
  expect(bundle).toContain("process.env.DSH_IM_RESIDENT === '1'")
  expect(bundle).toContain("process.env.DSH_IM_SYSTEMD_LISTEN === '1'")
  expect(bundle).toContain("process.env.DSH_IM_SYSTEMD_LISTEN !== '1' && !process.env.DSH_IM_SOCKET_PATH")
  const profile = readFileSync(new URL('../../im-feishu/examples/profiles/tenant-a-resident/cordis.patch.yml', import.meta.url), 'utf8')
  expect(profile).toContain('useSystemdStdio: false')
  expect(profile).toContain('resident: true')
  expect(profile).toContain('systemdListenFd: true')
  expect(profile).not.toContain('socketPath')
})

it('ships an opt-in single-daemon overlay and Stage 1 single-daemon profile without changing the M0 bundle', () => {
  const overlay = patchSchema.parse(load(readFileSync(new URL('single-daemon.patch.yml', root), 'utf8'), { schema: entryListSchema }))
  const runtimePatch = overlay.find(entry => entry.id === 'im-runtime')
  expect(runtimePatch).toBeDefined()
  const inserted = overlay.flatMap(entry => entry.insert ?? [])
  expect(inserted.map(entry => entry.id)).toEqual(['im-gateway'])
  expect(inserted[0]?.name).toBe('@deepseek-ai/dsh-experimental-im-feishu/gateway')
  expect(inserted[0]?.inject).toEqual(['storage', 'imRuntime'])

  const profileRoot = new URL('../../im-feishu/examples/profiles/tenant-a-stage1-single-daemon/', import.meta.url)
  const profile = z.object({ private: z.literal(true), dependencies: z.record(z.string(), z.string()),
    dsh: z.object({ profile: z.object({ bundles: z.array(z.string()) }) }) })
    .parse(JSON.parse(readFileSync(new URL('package.json', profileRoot), 'utf8')))
  expect(profile.dsh.profile.bundles).toEqual(['@deepseek-ai/dsh-base', manifest.name])
  for (const version of Object.values(profile.dependencies)) expect(version).toBe(manifest.version)

  const patchText = readFileSync(new URL('cordis.patch.yml', profileRoot), 'utf8')
  expect(patchText).toContain('inProcess: true')
  expect(patchText).toContain('@deepseek-ai/dsh-experimental-im-feishu/gateway')
  expect(patchText).toContain('/run/dsh-im-single/operator.sock')
  expect(patchText).toContain('enableMemoryInjection: false')
})
