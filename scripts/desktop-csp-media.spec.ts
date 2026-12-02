/**
 * Shipped desktop Tauri CSP media-src contract and browser enforcement test.
 * Proves the shipped policy allows HeroAtmosphere data:video/mp4 and Workbench
 * blob: media while blocking external media origins, and proves the pre-fix
 * baseline CSP (without media-src) rejects both local media sources.
 */
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { partitionMediaCspViolations, resolveTargetDesktopCsp } from './verify-video-workbench-webview.mjs'

const REPO_ROOT = resolve(import.meta.dirname, '..')
const TAURI_CONFIG_PATH = join(REPO_ROOT, 'apps/desktop/src-tauri/tauri.conf.json')
const HERO_VIDEO_PATH = join(REPO_ROOT, 'packages/experimental/desktop-hero-atmosphere/media/hero.mp4')

interface TauriConfigShape {
  app: {
    security: {
      csp: string
    }
  }
}

interface PlaywrightRouteLike {
  request(): { url(): string }
  continue(): Promise<void>
  abort(): Promise<void>
}

interface PlaywrightPageLike {
  route(pattern: string, handler: (route: PlaywrightRouteLike) => Promise<void>): Promise<void>
  goto(url: string): Promise<unknown>
  evaluate<Arg, Result>(fn: (arg: Arg) => Promise<Result>, arg: Arg): Promise<Result>
  close(): Promise<void>
}

interface PlaywrightBrowserLike {
  newPage(): Promise<PlaywrightPageLike>
  close(): Promise<void>
}

interface PlaywrightModuleLike {
  chromium: {
    launch(options: { headless: boolean }): Promise<PlaywrightBrowserLike>
  }
}

interface ViolationRecord {
  effectiveDirective: string
  blockedURI: string
}

interface VideoLoadResult {
  loaded: boolean
  readyState: number
  width: number
}

interface ProbeOutcome {
  dataResult: VideoLoadResult
  blobResult: VideoLoadResult
  remoteResult?: VideoLoadResult | undefined
  violations: ViolationRecord[]
}

function parseCspDirectives(csp: string): Map<string, string[]> {
  const directives = new Map<string, string[]>()
  for (const raw of csp.split(';')) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    const [name, ...values] = trimmed.split(/\s+/)
    if (name !== undefined) directives.set(name, values)
  }
  return directives
}

/** Remove the media-src directive to reproduce the pre-fix baseline desktop CSP. */
function baselineCspWithoutMediaSrc(csp: string): string {
  return csp
    .split(';')
    .map(part => part.trim())
    .filter(part => part.length > 0 && !part.startsWith('media-src '))
    .join('; ')
}

describe('desktop Tauri CSP media-src policy', () => {
  it('adds narrow media-src self/blob/data while keeping all other directives intact', () => {
    const config = JSON.parse(readFileSync(TAURI_CONFIG_PATH, 'utf8')) as TauriConfigShape
    const directives = parseCspDirectives(config.app.security.csp)

    expect(directives.get('media-src')).toEqual(["'self'", 'blob:', 'data:'])
    expect(directives.get('default-src')).toEqual(["'self'"])
    expect(directives.get('frame-src')).toEqual(["'self'", 'blob:'])
    expect(directives.get('child-src')).toEqual(["'self'", 'blob:'])
    expect(directives.get('script-src')).toEqual(["'self'", 'asset:', 'http://asset.localhost', 'https://asset.localhost'])
    expect(directives.get('style-src')).toEqual(["'self'", "'unsafe-inline'"])
    expect(directives.get('img-src')).toEqual(["'self'", 'asset:', 'data:', 'http://asset.localhost', 'https://asset.localhost'])
    expect(directives.get('connect-src')).toEqual(['ipc:', 'http://ipc.localhost'])
  })

  it('allows Hero data:video/mp4 and Workbench blob: playback under shipped CSP while rejecting both on baseline CSP', async () => {
    const config = JSON.parse(readFileSync(TAURI_CONFIG_PATH, 'utf8')) as TauriConfigShape
    const shippedCsp = config.app.security.csp
    const baselineCsp = baselineCspWithoutMediaSrc(shippedCsp)
    const heroBase64 = readFileSync(HERO_VIDEO_PATH).toString('base64')

    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const csp = url.searchParams.get('mode') === 'baseline' ? baselineCsp : shippedCsp
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': csp,
      })
      res.end('<!doctype html><html><head><meta charset="utf-8"></head><body></body></html>')
    })
    await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done) })

    const address = server.address()
    if (address === null || typeof address === 'string') {
      throw new Error('Failed to bind ephemeral loopback server')
    }
    const origin = `http://127.0.0.1:${address.port}`

    const requireFromWeb = createRequire(join(REPO_ROOT, 'apps/web/package.json'))
    const playwright = requireFromWeb('playwright') as PlaywrightModuleLike
    const browser = await playwright.chromium.launch({ headless: true })

    try {
      async function probeMediaUnderMode(mode: 'shipped' | 'baseline', includeRemote: boolean): Promise<ProbeOutcome> {
        const page = await browser.newPage()
        await page.route('**/*', (route) => {
          const reqUrl = route.request().url()
          if (reqUrl.startsWith(`${origin}/`) || reqUrl.startsWith('data:') || reqUrl.startsWith('blob:')) {
            return route.continue()
          }
          return route.abort()
        })
        try {
          await page.goto(`${origin}/?mode=${mode}`)
          return await page.evaluate(async ({ base64, testRemote }: { base64: string; testRemote: boolean }): Promise<ProbeOutcome> => {
            const violations: ViolationRecord[] = []
            document.addEventListener('securitypolicyviolation', (event) => {
              violations.push({
                effectiveDirective: event.effectiveDirective,
                blockedURI: event.blockedURI,
              })
            })

            const loadVideo = (src: string) => new Promise<{ loaded: boolean; readyState: number; width: number }>((resolveVideo) => {
              const video = document.createElement('video')
              video.muted = true
              video.playsInline = true
              let settled = false
              const finish = (loaded: boolean) => {
                if (settled) return
                settled = true
                resolveVideo({ loaded, readyState: video.readyState, width: video.videoWidth })
              }
              video.addEventListener('loadedmetadata', () => { finish(true) }, { once: true })
              video.addEventListener('error', () => { finish(false) }, { once: true })
              setTimeout(() => { finish(video.readyState >= 1) }, 2000)
              video.src = src
              document.body.appendChild(video)
            })

            const dataResult = await loadVideo(`data:video/mp4;base64,${base64}`)

            const binary = atob(base64)
            const bytes = new Uint8Array(binary.length)
            for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
            const blobUrl = URL.createObjectURL(new Blob([bytes], { type: 'video/mp4' }))
            const blobResult = await loadVideo(blobUrl)
            URL.revokeObjectURL(blobUrl)

            let remoteResult: { loaded: boolean; readyState: number; width: number } | undefined
            if (testRemote) {
              remoteResult = await loadVideo('https://example.invalid/blocked.mp4')
            }

            // Allow queued securitypolicyviolation events to deliver before returning.
            await new Promise<void>((done) => { setTimeout(() => { done() }, 100) })
            return { dataResult, blobResult, remoteResult, violations }
          }, { base64: heroBase64, testRemote: includeRemote })
        } finally {
          await page.close()
        }
      }

      const shippedLocal = await probeMediaUnderMode('shipped', false)
      expect(shippedLocal.violations).toEqual([])
      expect(shippedLocal.dataResult.loaded).toBe(true)
      expect(shippedLocal.dataResult.width).toBeGreaterThan(0)
      expect(shippedLocal.blobResult.loaded).toBe(true)
      expect(shippedLocal.blobResult.width).toBeGreaterThan(0)

      const shippedRemote = await probeMediaUnderMode('shipped', true)
      expect(shippedRemote.remoteResult?.loaded).toBe(false)
      expect(shippedRemote.violations.some(v => v.effectiveDirective === 'media-src' && v.blockedURI.includes('example.invalid'))).toBe(true)

      const baseline = await probeMediaUnderMode('baseline', false)
      expect(baseline.dataResult.loaded).toBe(false)
      expect(baseline.blobResult.loaded).toBe(false)
      expect(baseline.violations.some(v => v.effectiveDirective === 'media-src' && v.blockedURI === 'data')).toBe(true)
      expect(baseline.violations.some(v => v.effectiveDirective === 'media-src' && v.blockedURI === 'blob')).toBe(true)
    } finally {
      await browser.close()
      server.closeAllConnections()
      await new Promise<void>((done) => { server.close(() => { done() }) })
    }
  }, 30_000)

  it('partitions media-src violations separately without suppressing pre-existing font-src or connect-src violations', () => {
    const sample = [
      { effectiveDirective: 'font-src', violatedDirective: 'font-src', blockedURI: 'data' },
      { effectiveDirective: 'connect-src', violatedDirective: 'connect-src', blockedURI: 'http://127.0.0.1:55223/open-in-app/apps' },
      { effectiveDirective: 'media-src', violatedDirective: 'media-src', blockedURI: 'data' },
      { effectiveDirective: '', violatedDirective: "media-src 'self'", blockedURI: 'blob' },
    ]
    const { mediaViolations, otherViolations } = partitionMediaCspViolations(sample)
    expect(mediaViolations).toHaveLength(2)
    expect(otherViolations).toEqual([sample[0], sample[1]])
  })

  it('extracts compiled CSP cleanly from packed Rust string literals without trailing devUrl', () => {
    const config = JSON.parse(readFileSync(TAURI_CONFIG_PATH, 'utf8')) as TauriConfigShape
    const legacyCsp = baselineCspWithoutMediaSrc(config.app.security.csp)
    const dir = mkdtempSync(join(tmpdir(), 'csp-binary-extract-'))
    try {
      const macos = join(dir, 'Contents', 'MacOS')
      mkdirSync(macos, { recursive: true })
      writeFileSync(
        join(macos, 'dsh-desktop'),
        Buffer.from(`index.html${legacyCsp}http://localhost:1420/\0\0icon`, 'latin1'),
      )
      const resolved = resolveTargetDesktopCsp(dir, REPO_ROOT)
      expect(resolved.csp).toBe(legacyCsp)
      expect(resolved.csp).not.toContain('http://localhost:1420/')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
