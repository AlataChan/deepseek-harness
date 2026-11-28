import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { chmod, mkdir, readdir, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import * as HostPlugin from '../src/index.ts'
import { createTestHost, type TestHostFixture } from './harness.ts'

const hosts: TestHostFixture[] = []

afterEach(async () => {
  await Promise.all(hosts.splice(0).map(h => h.dispose()))
})

async function startFixtureServer(payload: Buffer): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
    res.end(payload)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (typeof address !== 'object' || address === null) throw new Error('missing server address')
  return {
    url: `http://127.0.0.1:${address.port}/agent-browser-darwin-arm64`,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => {
      if (err) reject(err)
      else resolve()
    })),
  }
}

describe('browser-operation lazy setup, checksum verification, and atomic staging', () => {
  it('stays lazy on load/status, rejects missing/tampered binaries, and recovers on atomic staging', async () => {
    const host = await createTestHost()
    hosts.push(host)
    const runtimeRoot = join(host.tempDir, 'runtime')

    const fakeScript = Buffer.from('#!/bin/sh\nif [ "$1" = "--version" ]; then echo "agent-browser 0.43.0"; exit 0; fi\necho "{}"\n', 'utf8')
    const expectedSha = createHash('sha256').update(fakeScript).digest('hex')
    const server = await startFixtureServer(fakeScript)

    try {
      const resolved = HostPlugin.resolveConfig({
        runtimeRoot,
        expectedBinarySha256: expectedSha,
        downloadUrl: server.url,
        executablePath: process.execPath,
      })
      const runner = HostPlugin.mountBrowserOperationHost(host.ctx, resolved)!
      expect(runner).toBeDefined()

      // Lazy: status checks readiness without creating runtime directories or downloading.
      const before = await runner.status()
      expect(before.available).toBe(true)
      expect(before.dependencyReady).toBe(false)
      expect(before.code).toBe('NEED_SETUP')

      const owner = await host.createAgent('lazy-session')
      const navMissing = await runner.navigate(owner.agent, new AbortController().signal, { url: 'https://example.com' })
      expect(navMissing.ok).toBe(false)
      expect(navMissing.code).toBe('NEED_SETUP')

      // Atomic staging installs and promotes installation-record.json cleanly.
      const record = await runner.install()
      expect(record.version).toBe('0.43.0')
      expect(record.sha256).toBe(expectedSha)
      const after = await runner.status()
      expect(after.dependencyReady).toBe(true)

      // Tampering with the staged binary triggers CHECKSUM_MISMATCH BEFORE execution.
      await writeFile(record.binaryPath, '#!/bin/sh\necho PWNED\n', 'utf8')
      const navTampered = await runner.navigate(owner.agent, new AbortController().signal, { url: 'https://example.com' })
      expect(navTampered.ok).toBe(false)
      expect(navTampered.code).toBe('CHECKSUM_MISMATCH')

      // Re-staging in the SAME live session preserves recovery without restarting Host.
      const recovered = await runner.install()
      expect(recovered.binaryPath).not.toBe(record.binaryPath)
      const verified = await HostPlugin.resolveAndVerifyPinnedBinary(resolved)
      expect(verified.ok).toBe(true)
    } finally {
      await server.close()
    }
  })

  it('rejects checksum mismatch on download, cleans failed generation, and preserves prior promoted generation', async () => {
    const host = await createTestHost()
    hosts.push(host)
    const runtimeRoot = join(host.tempDir, 'runtime')

    const validScript = Buffer.from('#!/bin/sh\necho "agent-browser 0.43.0"\n', 'utf8')
    const validSha = createHash('sha256').update(validScript).digest('hex')
    let serveTampered = false
    const server = createServer((_req, res) => {
      res.writeHead(200)
      res.end(serveTampered ? Buffer.from('corrupt-bytes') : validScript)
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address() as { port: number }

    try {
      const resolved = HostPlugin.resolveConfig({
        runtimeRoot,
        expectedBinarySha256: validSha,
        downloadUrl: `http://127.0.0.1:${addr.port}/bin`,
      })
      const firstRecord = await HostPlugin.installPinnedRuntime(resolved)
      serveTampered = true
      await expect(HostPlugin.installPinnedRuntime(resolved)).rejects.toThrow('SHA-256 mismatch')

      // Prior valid generation must remain intact and pass verification.
      const verified = await HostPlugin.resolveAndVerifyPinnedBinary(resolved)
      expect(verified).toMatchObject({ ok: true, binaryPath: firstRecord.binaryPath, sha256: validSha })
      const generationsDir = join(HostPlugin.releaseInstallRoot(resolved), 'generations')
      expect(await readdir(generationsDir)).toHaveLength(1)
    } finally {
      await new Promise<void>(resolve => server.close(() => { resolve() }))
    }
  })

  it('rejects corrupt bundled bytes and leaves no installed generation', async () => {
    const host = await createTestHost()
    hosts.push(host)
    const bundledArtifactPath = join(host.tempDir, 'agent-browser.gz')
    await writeFile(bundledArtifactPath, gzipSync('wrong binary'))
    const config = HostPlugin.resolveConfig({ runtimeRoot: join(host.tempDir, 'runtime'), bundledArtifactPath })

    await expect(HostPlugin.installPinnedRuntime(config)).rejects.toThrow('SHA-256 mismatch')
    expect(await HostPlugin.resolveAndVerifyPinnedBinary(config)).toMatchObject({ ok: false, code: 'NEED_SETUP' })
    expect(await readdir(join(HostPlugin.releaseInstallRoot(config), 'generations'))).toEqual([])
  })

  it('refuses symlinked binaries, escaping installation records, and concurrent .setup.lock', async () => {
    const host = await createTestHost()
    hosts.push(host)
    const runtimeRoot = join(host.tempDir, 'runtime')
    const realBin = join(host.tempDir, 'real-bin')
    const symBin = join(host.tempDir, 'sym-bin')
    const content = Buffer.from('#!/bin/sh\necho "agent-browser 0.43.0"\n', 'utf8')
    const sha = createHash('sha256').update(content).digest('hex')
    await writeFile(realBin, content)
    await chmod(realBin, 0o755)
    await symlink(realBin, symBin)

    const symCfg = HostPlugin.resolveConfig({ runtimeRoot, binaryPath: symBin, expectedBinarySha256: sha })
    const symRes = await HostPlugin.resolveAndVerifyPinnedBinary(symCfg)
    expect(symRes).toMatchObject({ ok: false, code: 'CHECKSUM_MISMATCH' })

    const cfg = HostPlugin.resolveConfig({ runtimeRoot, expectedBinarySha256: sha })
    const installRoot = HostPlugin.releaseInstallRoot(cfg)
    await mkdir(installRoot, { recursive: true })
    await writeFile(
      join(installRoot, 'installation-record.json'),
      JSON.stringify({
        schemaVersion: 1,
        manifestDigest: HostPlugin.RUNTIME_MANIFEST_DIGEST,
        lockId: HostPlugin.RUNTIME_LOCK_ID,
        version: '0.43.0',
        platform: HostPlugin.platformLockKey(),
        installedAt: new Date().toISOString(),
        installRoot,
        binaryPath: '/tmp/outside-root',
        sha256: sha,
        bytes: content.byteLength,
      }),
    )
    const escapeRes = await HostPlugin.resolveAndVerifyPinnedBinary(cfg)
    expect(escapeRes).toMatchObject({ ok: false, code: 'CHECKSUM_MISMATCH' })

    // Held .setup.lock rejects concurrent setup cleanly.
    const lockDir = join(installRoot, '.setup.lock')
    await mkdir(lockDir, { recursive: true })
    await expect(HostPlugin.installPinnedRuntime(cfg)).rejects.toThrow('setup already in progress')
  })
})
