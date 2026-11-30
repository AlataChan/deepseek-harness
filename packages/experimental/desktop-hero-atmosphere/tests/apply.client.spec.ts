// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { apply, inject } from '../src/client/index.ts'
import type { HeroAtmosphereInjected } from '../src/client/HeroAtmosphere.tsx'

beforeEach(() => {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: vi.fn(() => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  })
})

async function bench() {
  const ctx = new Context()
  await ctx.plugin(SlotRegistry).await()
  const slots = ctx.get('slots') as SlotRegistry
  slots.register(
    { name: 'root', children: { conversation: { kind: 'single', scope: 'root' } } } as never,
    () => null,
  )
  slots.register(
    { name: 'conversation', children: { 'conversation.atmosphere': { kind: 'single', scope: 'root' } } } as never,
    () => null,
  )
  return { ctx, slots }
}

describe('desktop-hero-atmosphere client apply', () => {
  it('declares only the services it uses', () => {
    expect(inject).toEqual(['slots'])
  })

  it('injects the plate into conversation.atmosphere', async () => {
    const b = await bench()
    await b.ctx.plugin({ inject: [...inject], apply }).await()
    expect(b.slots.entries('conversation.atmosphere')).toHaveLength(1)
    const injected = (b.slots.entries('conversation.atmosphere')[0]!.inject as unknown as () => HeroAtmosphereInjected)()
    expect(injected.posterUrl.endsWith('/media/poster.jpg')).toBe(true)
    expect(injected.driftUrl.endsWith('/media/k1.jpg')).toBe(true)
    expect(injected.videoUrl.endsWith('/media/hero.mp4')).toBe(true)
    expect(injected.hooks.reducedMotion.getSnapshot()).toBe(false)
  })

  it('defines Light and Dark sea-emerald CTA token overrides in surfaces.css', () => {
    const css = readFileSync(
      resolve(process.cwd(), 'packages/experimental/desktop-hero-atmosphere/src/client/surfaces.css'),
      'utf8',
    )
    expect(css).toContain('body:not([data-ds-dark-theme])')
    expect(css).toContain('body[data-ds-dark-theme]')
    expect(css).toContain('--dsw-alias-button-info-fill:')
    expect(css).toContain('--dsw-alias-button-info-hover:')
    expect(css).toContain('--dsw-alias-state-business-primary:')
    expect(css).toContain('--dsw-alias-state-business-tertiary:')
  })

  it('ships compact JPEG poster/k1 and H.264 MP4 loop with a scoped Light/Dark Hero veil', () => {
    const pkgDir = resolve(process.cwd(), 'packages/experimental/desktop-hero-atmosphere')
    const poster = readFileSync(resolve(pkgDir, 'media/poster.jpg'))
    const k1 = readFileSync(resolve(pkgDir, 'media/k1.jpg'))
    const video = readFileSync(resolve(pkgDir, 'media/hero.mp4'))

    // JPEG SOI markers (FF D8 FF) and compact size budgets.
    expect([poster[0], poster[1], poster[2]]).toEqual([0xff, 0xd8, 0xff])
    expect([k1[0], k1[1], k1[2]]).toEqual([0xff, 0xd8, 0xff])
    expect(poster.byteLength).toBeGreaterThan(10_000)
    expect(poster.byteLength).toBeLessThan(120_000)
    expect(k1.byteLength).toBeGreaterThan(10_000)
    expect(k1.byteLength).toBeLessThan(120_000)
    expect(video.subarray(4, 8).toString('ascii')).toBe('ftyp')
    expect(video.byteLength).toBeGreaterThan(50_000)
    expect(video.byteLength).toBeLessThan(400_000)

    const veilCss = readFileSync(resolve(pkgDir, 'src/client/HeroAtmosphere.module.css'), 'utf8')
    expect(veilCss).toContain('.veil {')
    expect(veilCss).toContain('linear-gradient(')
    expect(veilCss).toContain(':global(body[data-ds-dark-theme]) .veil')
    expect(veilCss).toContain('--dsw-alias-bg-base')
  })
})
